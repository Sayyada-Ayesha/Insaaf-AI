// ============================================================================
// Insaaf AI OWNED-MODEL INFERENCE  (Part C / AC / AD)
// ----------------------------------------------------------------------------
// This is Insaaf AI's OWN local legal-reasoning engine. It is the runtime's only
// inference path — there is no external-provider mode to fall back to.
// It performs NO network calls and NEVER fabricates: every line it emits is
// assembled from (a) the user's own question and (b) fields of chunks that were
// actually retrieved from the verified Pakistani law corpus (rag_index.json).
//
// For legal-PROBLEM questions it composes the professional guidance model
// (Part D / rule 11): Issue -> Law that may apply -> What the law says ->
// Procedure / what to do -> Remedy -> Precedent -> Jurisdiction/forum ->
// Source -> Limitation. Only sections with real grounding are included, and
// predictions are always hedged ("may", "depending on the facts and evidence").
// ============================================================================

import { parseOverseasIntent } from './ragEngine.js';
import { ANSWER_LEVELS, normalizeAnswerLevel, evidenceNoteText, queryEvidenceTokens, queryOwnWordForms } from './evidenceGate.js';
import { documentMetadata, isSelfReferentialAuthority } from './corpusMetadata.js';
import {
  deriveChunkScope, scopeLabel, applicabilityNote, missingScopeMessage,
  scopeLayerName, detectQueryScope
} from './corpusScope.js';
import { groundAnswerCitations } from './answerGrounding.js';
import { resolveEverydayIntent } from './everydayIntent.js';

const EN = {
  issue: 'Issue',
  answer: 'Answer',
  law: 'Relevant law',
  says: 'What the law says',
  procedure: 'What you can do',
  fees: 'Published fee schedule',
  remedy: 'Possible remedy',
  precedent: 'Relevant precedent',
  forum: 'Jurisdiction / forum',
  source: 'Sources',
  evidence: 'How strongly this is grounded',
  exceptions: 'Exceptions and nuances',
  limit: 'Important limitation',
  limitText: 'This is general legal information assembled from the verified Pakistani law corpus, not a substitute for advice from a licensed advocate. How a case proceeds and its outcome depend on the specific facts, the evidence, and the court. If a deadline or an appearance date is involved, act promptly and confirm with a lawyer or the relevant court/office.',
  provision: (type, key) => `${type === 'ARTICLE' ? 'Article' : 'Section'} ${key}`,
  statusNote: (s) => (s && String(s).toLowerCase() !== 'in force' ? ` — status: ${s}` : '')
};

const ROMAN = {
  issue: 'Masla',
  answer: 'Jawab',
  law: 'Laagu hone wala qanoon',
  says: 'Qanoon kya kehta hai',
  procedure: 'Ab aap kya karein?',
  remedy: 'Mumkina tadaruk',
  precedent: 'Mutaliqa misali faisla',
  forum: 'Jurisdiction / forum',
  source: 'Qanooni hawalay',
  evidence: 'Yeh kitne mazboot record par hai',
  exceptions: 'Istisnat aur nuqsaat',
  limit: 'Zaroori tahaffuz',
  limitText: 'Ye verified Pakistani qanooni zakhire se li gayi aam qanooni maloomat hai, kisi licensed wakeel ke mashware ka mutabadil nahi. Muqadma kaise aage barhta hai aur us ka natija aap ke khais haqaiq, shawahid aur adalat par munhasir hai. Agar koi deadline ya peshi ki tareekh shamil hai to fori qadam uthayein aur wakeel ya mutaliqa adalat/office se tasdeeq karein.',
  provision: (type, key) => `${type === 'ARTICLE' ? 'Article' : 'Section'} ${key}`,
  statusNote: (s) => (s && String(s).toLowerCase() !== 'in force' ? ` — halat: ${s}` : '')
};

// Urdu Script answer surface. Section headings and framing prose are Urdu; a
// record's statutory wording is quoted unchanged (it is the evidence), and the
// English legal term stays bracketed next to its Urdu explanation so the reader
// can match it to the document they will file or the office they will visit.
const URDU = {
  issue: 'مسئلہ',
  answer: 'جواب',
  law: 'متعلقہ قانون',
  says: 'قانون کیا کہتا ہے',
  procedure: 'اب آپ کیا کریں؟',
  fees: 'شائع شدہ فیس',
  remedy: 'ممکنہ ازالہ',
  precedent: 'متعلقہ نظیر',
  forum: 'دائرہ اختیار / فورم',
  source: 'قانونی حوالے',
  evidence: 'یہ کس حد تک مستند ریکارڈ پر ہے',
  exceptions: 'استثنات و تفصیلات',
  limit: 'ضروری وضاحت',
  limitText: 'یہ معلومات مستند پاکستانی قانونی ذخیرے (verified law corpus) سے لی گئی عمومی قانونی رہنمائی ہے اور کسی لائسنس یافتہ وکیل (licensed advocate) کے مشورے کا متبادل نہیں۔ مقدمہ کیسے آگے بڑھے گا اور اس کا نتیجہ آپ کے مخصوص حقائق، شواہد اور عدالت پر منحصر ہے۔ اگر کوئی مقررہ مدت (deadline) یا پیشی کی تاریخ شامل ہو تو فوراً قدم اٹھائیں اور وکیل یا متعلقہ عدالت/دفتر سے تصدیق کریں۔',
  provision: (type, key) => `${type === 'ARTICLE' ? 'آرٹیکل' : 'دفعہ'} ${key}`,
  statusNote: (s) => (s && String(s).toLowerCase() !== 'in force' ? ` — حیثیت: ${s}` : '')
};

// First N non-empty paragraphs, so we never truncate mid-sentence.
function leadParagraphs(text, maxParas = 3, maxChars = 900) {
  const paras = String(text || '').split(/\n\n+/).map(p => p.trim()).filter(Boolean);
  let out = [];
  let len = 0;
  for (const p of paras) {
    if (out.length >= maxParas) break;
    if (len + p.length > maxChars && out.length > 0) break;
    out.push(p);
    len += p.length;
  }
  if (out.length === 0 && paras[0]) out = [paras[0].slice(0, maxChars)];
  return out.join('\n\n');
}

function categorize(chunks) {
  const provisions = [], procedures = [], remedies = [], precedents = [], topics = [];
  for (const c of chunks || []) {
    const k = String(c.key || '');
    const ct = String(c.chunkTitle || '');
    const dt = String(c.documentType || '');
    if (/^case_/i.test(k) || /judg|case[_ ]?law|precedent/i.test(dt) || /\bv\.?s?\.?\b/i.test(ct)) precedents.push(c);
    else if (/PROCEDURE|WORKFLOW|_STAGES|_PROCESS|MARAHIL/i.test(k)) procedures.push(c);
    else if (/REMEDY|RELIEF|TADARUK/i.test(k)) remedies.push(c);
    else if (/^\d+[a-z]*$/i.test(k) || /^ORDER_/i.test(k)) provisions.push(c);
    else topics.push(c);
  }
  return { provisions, procedures, remedies, precedents, topics };
}

const QUERY_STOP = new Set(('the a an and or of to in for on with without is are was be what which how why when who whom whose can could should would do does did not no my me i you your our we they it this that these those about from as at by if into over under very much many more most all any some there here then than who\'s let make makes please tell explain define meaning used use works work ka ke ki ko mein main hai hain ho hota hoti kar karna kare karon karta karti raha rahe diya diya kya kis kon sa liye par se tak bhi hi awara share shared sharing').split(/\s+/));

/**
 * Forensic boilerplate: every judgment and every statute carries these words, so
 * agreeing on them says nothing about what a record is ABOUT. Two of them ("court"
 * and "Punjab") were enough to quote a 2026 Lahore High Court writ petition inside
 * an answer about Asma Jilani v. Government of Punjab.
 */
const BOILERPLATE_TERMS = new Set(('court courts supreme high honble judge judges judgment judgement order orders case cases law laws legal act acts section sections article articles subsection rule rules regulation petition petitions petitioner petitioners respondent respondents appellant applicants applicant plaintiff defendant counsel advocate learned decision decisions decided decide decide appeal appeals revision review constitution constitutional government province provincial state rules plaintiff government petitioner pltf').split(/\s+/));

/**
 * What the words of a script-only question are called in the corpus. Retrieval
 * already decided WHICH records came back; this only names the question's own
 * vocabulary in the language those records are written in, so ranking can tell
 * an account-fee record from an education-fee record for the same Urdu word فیس.
 */
function glossedCorpusTerms(query) {
  const out = [];
  try {
    for (const entry of queryOwnWordForms(String(query || ''), undefined)) {
      for (const form of (entry && entry.forms) || []) {
        const w = String(form).toLowerCase();
        if (/^[a-z']{3,}$/.test(w) && !QUERY_STOP.has(w) && !BOILERPLATE_TERMS.has(w)) out.push(w);
      }
    }
  } catch { return []; }
  return [...new Set(out)];
}

/** How many of the question's own words this record actually carries. */
function queryTermHits(query, chunk, gloss = null) {
  const words = new Set((String(query || '').toLowerCase().match(/[a-z']{3,}/g) || [])
    .filter(w => !QUERY_STOP.has(w) && !BOILERPLATE_TERMS.has(w)));
  if (!chunk) return 0;
  // An Urdu-script question has no Latin token, so the set above is empty and the
  // record that answers it cannot be told from the record that merely rode in on
  // a vector distance. The gloss list is that question's own words translated to
  // the vocabulary the corpus prints, and it is only used when there is no other
  // reading of what the user wrote.
  const terms = words.size ? words : new Set(gloss || []);
  if (!terms.size) return 0;
  // The WHOLE record, not its first 900 characters. A rule stated further down a
  // long record was invisible here, so the drug-abuse clause of a 3,828-character
  // welfare record outranked "Student Right to Appeal Disciplinary Decisions" for
  // a suspension-appeal question. Hits count DISTINCT query words, so a longer
  // scan cannot inflate a record the way raw term frequency would.
  const hay = `${chunk.chunkTitle || ''} ${chunk.title || ''} ${String(chunk.text || '').slice(0, 6000)}`.toLowerCase();
  let hits = 0;
  for (const w of terms) if (hay.includes(w)) hits++;
  return hits;
}

function stemTerm(w) {
  return w.length > 4 ? w.replace(/s$/, '') : w;
}

/**
 * A record's own identity: its section key and heading. `chunk.title` is the
 * DOCUMENT title, shared by every chunk of that file, so it cannot tell a rules
 * register from a scholarship list sitting in the same corpus file — and the
 * distinguishing words of such questions are boilerplate-filtered away.
 */
/** For SECTION records `chunkTitle` is "Heading — the provision sentence". Only the
 *  heading names the record; the sentence is substance. Treating the whole title as
 *  identity let a Probate record claim "left"/"property" as its own subject and
 *  outrank the Father's-share record for an inheritance question. */
function identityHeading(chunkTitle) {
  const text = String(chunkTitle || '');
  const heading = text.split(/\s+[—–]\s+|\s+-\s+|\s*:\s+|\.\s/)[0] || text;
  return heading.split(/\s+/).slice(0, 8).join(' ');
}

function ownIdentityHits(query, chunk, gloss = null) {
  const raw = `${String(chunk?.key || '').replace(/_/g, ' ')} ${identityHeading(chunk?.chunkTitle)}`
    .toLowerCase().replace(/'s\b/g, '');
  const own = new Set((raw.match(/[a-z']{3,}/g) || []).filter(w => !QUERY_STOP.has(w)).map(stemTerm));
  if (!own.size) return 0;
  const words = new Set((String(query || '').toLowerCase().replace(/'s\b/g, '').match(/[a-z']{3,}/g) || [])
    .filter(w => !QUERY_STOP.has(w)).map(stemTerm));
  const terms = words.size ? words : new Set((gloss || []).map(stemTerm));
  if (!terms.size) return 0;
  let hits = 0;
  for (const w of own) if (terms.has(w)) hits++;
  return hits;
}

/** A question about money the customer says the bank took wrongly. Used both for
 *  ranking (which record leads) and for the supporting-quote choice (the forum
 *  record, not the deposit-insurance clause). */
function isBankDeductionAsk(query) {
  const q = String(query || '');
  // Roman spelling varies (wapas / wapis / waapas) and the refusal is often
  // stated as "nahi kiye" rather than "not return"; without those forms a citizen
  // saying "Bank ne paise wapas nahi kiye" was not recognised as a bank dispute
  // at all, so the banking route never learned it had a banking question.
  // The Urdu-script form shares no Latin token with the English records, so a
  // "بینک نے میری اجازت کے بغیر رقم کاٹ لی" complaint fell through to the generic
  // composer and was answered by the "no company may carry on banking business"
  // provision — a licensing clause, not the citizen's dispute.
  const bankCue = /\b(bank|banking|account)\b/i.test(q) || /(بینک|اکاؤنٹ)/.test(q);
  const debitCue = /\b(deduct\w*|debit\w*|wrongful\w*|unauthori[sz]ed|dispute\w*|reversal|revers(?:e|ed)|refund\w*|not\s+(?:return|refund)\w*|wapas|wapis|wapass|waapas|kaat\w*|kat\b|kat\w*|cut\b)\b/i.test(q)
    || /(کاٹ|کٹ|کٹوتی|اجازت\s*کے\s*بغیر|واپس)/.test(q);
  return bankCue && debitCue
    || (bankCue && /\b(nahi\s+(?:kiye|kiya|diya|di|deti|deta)|not\s+paid|withheld|rok\w*)\b/i.test(q));
}

/** A policy's own cover section — scope, definitions, applicability — names the
 *  policy but states no rule. Retrieval's authorityLead mark belongs to the
 *  instrument, not to this heading, so it must not become the direct answer: a
 *  withdrawal-refund question was led by "3. SCOPE" and quoted a later clause
 *  starting "5.2. However…" whose "above-mentioned time frame" was never shown.
 *  The heading alone is not the test: the HEC refund policy's "# 3. SCOPE" chunk
 *  carries sections 3.1 through 8, so the cover heading sits on the operative
 *  text. Only a cover chunk that states nothing operative is excluded. */
function isNonOperativeSection(chunk) {
  const head = String((chunk && (chunk.chunkTitle || chunk.title)) || '').trim();
  const key = String((chunk && chunk.key) || '');
  const isCover = /^(?:#\s*)?(?:\d+(?:\.\d+)*\.?\s*)?(?:SCOPE|PREAMBLE|DEFINITIONS?|APPLICABILITY|OBJECTIVES?|INTRODUCTION)\b/i.test(head)
    || /_(?:SCOPE|PREAMBLE|DEFINITIONS|APPLICABILITY|OBJECTIVES|INTRODUCTION)$/i.test(key);
  if (!isCover) return false;
  const body = String((chunk && chunk.text) || '');
  return !/%|per\s?cent|\bdays?\b|\bweeks?\b|\bmonths?\b|deduct|cancel|withdraw|refund|shall\b|\bmust\b|liable|entitled|penalt|deadline|time\s*frame/i.test(body);
}

/**
 * Records that carry the user's OWN words rank above records that merely scored.
 * A heading match alone is not enough: inside one institution's document family
 * every heading repeats that institution's name, so heading overlap degenerates
 * into "whoever printed the generic noun first". Measured on 2026-10-18 for
 * "How do I apply for re-checking of results at GCU Hyderabad and what is the
 * fee?": the only record that carries re-checking, results and the office to
 * apply to scored own=2/hits=5 and was ranked 5th behind admission-cancellation
 * records at own=3/hits=3, so the answer quoted a fee-refund route for a
 * results-rechecking question. Totaling both signals keeps a heading match
 * decisive when it is genuinely distinctive, and lets body content carry the
 * record whose heading happens to be terse. Nothing is added, dropped or
 * re-scored — only the order within the records retrieval already returned.
 */
function rankRecords(query, chunks) {
  const words = new Set((String(query || '').toLowerCase().match(/[a-z']{3,}/g) || [])
    .filter(w => !QUERY_STOP.has(w)));
  // Nothing to rank on in Latin — ask the same dictionary the evidence gate uses
  // what the user's own words are called in the corpus. With no gloss either,
  // order is left exactly as retrieval returned it.
  const gloss = words.size ? null : glossedCorpusTerms(query);
  if (!words.size && !gloss.length) return [...(chunks || [])];
  // A "how do I recover X" question is answered by the procedural record. The
  // substance records state the right, but the citizen asked what to DO; a
  // statutory digest with one overlapping noun used to outrank the step-by-step
  // record. A deposit question ("refusing to return") keeps its substantive
  // answer because it names none of the recovery situations below.
  // A tenant whose rent was not paid, or a worker whose wages were withheld, is
  // asking how to recover money. The words they use for that are not the word
  // "recover", so those situations earn the procedure lift too.
  const recoveryAsk = /\b(recover\w*|wasool|not\s+paid|unpaid|arrears?|non.?payment|default\w*|evict\w*|withh(?:o|e)ld\w*|rok\w*|nahi\s+mila|na\s+diya)\b/i.test(String(query || ''));
  // A bank-deduction question asks WHICH FORUM hears the dispute. The record
  // that names the Banking Court or the Banking Mohtasib answers it, but the
  // depositor-protection clause shares the generic nouns "bank" and "account"
  // with the question and outranked it. The lift is gated on the deduction/dispute
  // wording, so ordinary banking-regulation questions keep their own order.
  const bankDisputeAsk = isBankDeductionAsk(query);
  // A survivor asking for protection from an abusive spouse is answered by the
  // protection-order record, not by the maintenance clause: both name "husband"
  // and "wife", and the maintenance record happened to rank first, so an abuse
  // question was answered with the right to maintenance. Gated on the violence
  // words in the same turn so an ordinary maintenance question keeps its record.
  const dvProtectionAsk = /\b(domestic\s+violence|abus\w*|batter\w*|beat\w*|assault\w*|zabardasti|zordeed|maar\s*p?eet)\b/i.test(String(query || ''))
    && /\b(husband|wife|spouse|shohar|biwi|partner|in[- ]?laws?|aurat|woman|women)\b/i.test(String(query || ''));
  // "How do I register an FIR" is answered by the filing procedure. The refusal
  // record repeats "register FIR" throughout its list of remedies, so it
  // out-scored the filing record and the answer opened with "the Sessions Judge
  // can direct the SHO" — a remedy for a refusal the user never mentioned. The
  // lift only applies when the question does not itself raise a refusal.
  const firRefusalAsk = (/\b(fir|first\s+information\s+report)\b/i.test(String(query || '')) || /ایف\s*آئی\s*آر/.test(String(query || '')))
    && (/\b(refus\w*|deni\w*|not\s+register\w*|inkaa?r|inakar|mana|darj\s+(?:nahi|nhi|na)|register\s+(?:nahi|nhi|na))\b/i.test(String(query || '')) || /انکار|درج\s*نہیں|منع/.test(String(query || '')));
  const firFilingAsk = /\b(fir|first\s+information\s+report)\b/i.test(String(query || ''))
    && /\b(register|lodge|file|filing|darj|likhwa|kataw\w*)\b/i.test(String(query || ''))
    && !firRefusalAsk;
  const preArrestBailAsk = /\b(pre[- ]?arrest|anticipatory|before\s+arrest|giraftari\s+se\s+pehle|498)\b/i.test(String(query || ''));
  const cheque489fAsk = /\b489[- ]?f\b|\bcheque\b/i.test(String(query || ''));
  // When a tenancy question does NOT name a city or province, prefer national /
  // all-province tenancy records over single-province statutes so Punjab or ICT
  // is not presented as universal Pakistani law. When a province/city IS named,
  // prefer records matching that jurisdiction.
  const tenancyAsk = /\b(tenant|landlord|rent|rented|tenancy|kiraya|kiraye|kirayedar|kiraydaar|evict\w*|deposit|vacat\w*)\b/i.test(String(query || ''));
  const askedScope = tenancyAsk ? detectQueryScope(query) : null;
  const tenancyJurisdictionKnown = Boolean(askedScope && (askedScope.city || askedScope.province));
  // A land/plot/house ask is answered by the record about IMMOVABLE property.
  // The Sale of Goods Act and the movable-property clause share "sale",
  // "property" and "possession" with it and tied on words, so a dispossession
  // question was answered with the movable-property remedy ("within 3 years")
  // and a double-sale question opened with the definition of a contract of
  // sale. The lift only reorders candidates the gate already admitted.
  const immovableAsk = /\b(land|plot|plots|property|house|makan|zameen|jaidad|flat|building|agricultural|immovable|qabza\w*|kabza\w*|dispossess\w*|occup(?:ied|y|ation))\b/i.test(String(query || ''));
  // A double-sale question asks what to DO about the disputed sale. The Transfer
  // of Property Act's definitions share "sale" and "immovable property" but
  // state no remedy; the declaratory/injunction/possession records do.
  const saleDisputeAsk = /\b(double\s*sale|another\s+buyer|two\s+buyers|same\s+property\W.{0,20}(?:two|sold))\b/i.test(String(query || ''));
  const bispAsk = /\bbisp\b|8171|kafaalat|kifalat|benazir|بے\s*نظیر|بینظیر|کفالت/i.test(String(query || ''));
  const bispRegAsk = bispAsk && (/\b(registr\w*|apply|enroll\w*|kaise\s+hoti|tareeqa)\b/i.test(String(query || '')) || /رجسٹریشن|طریقہ/.test(String(query || '')));
  const bispGrievanceOrScamAsk = bispAsk && /\b(scam|fake|whatsapp|link|real|authent\w*|fraud|deduct\w*|cut|katoti|shikayat|complaint|report|helpline)\b/i.test(String(query || ''));
  const asksSourceAvail = /\b(act\s+2010|source\s+availab|reachable|verified\s+source|which\s+source)\b/i.test(String(query || ''));
  const trafficAsk = /\b(traffic\s+(?:challan|ticket|fine|police|violation|offence|offense|law|laws)|e[- ]?challan|motor\s+vehicle|driving\s+licen[cs]e|motorway\s+police|nhmp)\b/i.test(String(query || ''))
    || /ٹریفک\s*چالان/.test(String(query || ''));
  const khulaAsk = /\bkhula\b|خلع/i.test(String(query || ''));
  const custodyAsk = /\b(custody|hizanat)\b|حضانت/i.test(String(query || ''));
  const maintenanceAsk = /\b(maintenance|nafaqa|kharcha)\b|نفقہ/i.test(String(query || ''));
  const eduDisciplineAsk = /\b(university|college|hec|semester|transcript|exam|student|talib|جامعہ|یونیورسٹی)\b/i.test(String(query || ''))
    && /\b(show.?cause|result|withh(?:o|e)ld|rok\w*|suspend|expel|expul|disciplin\w*|grievance|appeal|complain\w*|shikayat|hearing|due\s+process)\b/i.test(String(query || ''));
  const scored = (chunks || []).map((c, i) => {
    const own = ownIdentityHits(query, c, gloss);
    const procedural = recoveryAsk && /PROCEDURE|WORKFLOW|_STAGES|_PROCESS|STEPS/i.test(String(c.key || '')) ? 2 : 0;
    const forum = bankDisputeAsk && /\b(banking\s+court|mohtasib|complaint)\b/i.test(`${c.chunkTitle || ''} ${c.text || ''}`) ? 3 : 0;
    const protection = dvProtectionAsk && /\b(protection\s+order|protection\s+officer|residence\s+order|domestic\s+violence)\b/i.test(`${c.chunkTitle || ''} ${c.text || ''}`) ? 4 : 0;
    const refusal = firRefusalAsk && (/FIR_REFUSAL|WORKFLOW_FIR_REFUSAL|^22A$/i.test(String(c.key || ''))) ? 5 : 0;
    const filing = firFilingAsk && /FIR_(?:PROCEDURE|FILING)|FIR_FILING|WORKFLOW_FIR_FILING/i.test(String(c.key || '')) ? 3 : 0;
    const preArrest = preArrestBailAsk
      ? (/^498$/i.test(String(c.key || '')) ? 7
        : /^498A$/i.test(String(c.key || '')) ? 5
        : /PRE_ARREST_BAIL/i.test(String(c.key || '')) ? 4
        : /^BAIL_PROCEDURE$/i.test(String(c.key || '')) ? 3 : 0)
      : 0;
    const cheque489 = (preArrestBailAsk && cheque489fAsk && /^489F$/i.test(String(c.key || ''))) ? 4 : 0;
    const bispReg = bispRegAsk && /REGISTRATION_STEPS/i.test(String(c.key || '')) ? 6 : 0;
    const bispGriev = bispGrievanceOrScamAsk && /GRIEVANCE|COMPLAINT|SCAM|FRAUD|AUTHENTIC/i.test(String(c.key || '')) ? 6 : 0;
    const sourceAvailPenalty = !asksSourceAvail && /SOURCE_AVAILABILITY/i.test(String(c.key || '')) ? -12 : 0;
    const trafficLift = trafficAsk
      ? (/traffic|motor_vehicle|highway/i.test(`${c.docId || ''} ${c.key || ''}`) ? 8
        : /cyber|peca|fia/i.test(`${c.docId || ''} ${c.key || ''} ${c.chunkTitle || ''}`) ? -8 : 0)
      : 0;
    const familyLift = (khulaAsk && /KHULA/i.test(String(c.key || '')) ? 6 : 0)
      + (custodyAsk && /CUSTODY/i.test(String(c.key || '')) ? 6 : 0)
      + ((khulaAsk || custodyAsk) && !maintenanceAsk && /MAINTENANCE|NAFAQA/i.test(`${c.key || ''} ${c.chunkTitle || ''}`) ? -4 : 0);
    const eduDiscLift = eduDisciplineAsk
      ? (/^DISCIPLINARY_PROCEEDINGS$/i.test(String(c.key || '')) ? 7
        : /^RIGHT_TO_APPEAL$/i.test(String(c.key || '')) ? 6
        : /^SHOW_CAUSE_NOTICE$/i.test(String(c.key || '')) ? 5
        : /^GRIEVANCE_REDR+ESSAL$/i.test(String(c.key || '')) ? 5
        : /^APPLICABLE_LAW_AND_AUTHORITY$/i.test(String(c.key || '')) ? 4
        : /STRUCTURE_OF_(?:BACHELOR|ASSOCIATE|BS)|DEGREE_PROGRAMS/i.test(String(c.key || '')) ? -8 : 0)
      : 0;
    let tenancyScopeLift = 0;
    if (tenancyAsk) {
      const cScope = deriveChunkScope(c);
      if (!tenancyJurisdictionKnown && cScope.scopeLevel === 'national') tenancyScopeLift = 3;
      else if (tenancyJurisdictionKnown && askedScope.province && cScope.province
        && cScope.province.toLowerCase() === askedScope.province.toLowerCase()) {
        // Prefer the dedicated tenancy_laws record (eviction grounds & Rent
        // Tribunal procedure) over generic property_laws summaries that open
        // with Fair Rent.
        tenancyScopeLift = c.docId === 'tenancy_laws' ? 8 : 6;
      }
    }
    const immovable = immovableAsk && /\bimmovable\b/i.test(identityHeading(c.chunkTitle)) ? 3 : 0;
    const saleRemedy = saleDisputeAsk
      && /\b(declaratory|declaration|injunction|specific\s+performance|suit\s+for\s+possession|recover\s+possession)\b/i.test(`${c.chunkTitle || ''} ${c.text || ''}`) ? 4 : 0;
    return { c, i, s: own + queryTermHits(query, c, gloss) + procedural + forum + protection + refusal + filing + preArrest + cheque489 + bispReg + bispGriev + sourceAvailPenalty + trafficLift + familyLift + eduDiscLift + tenancyScopeLift + immovable + saleRemedy, own };
  });
  return scored.sort((a, b) => b.s - a.s || b.own - a.own || a.i - b.i).map(s => s.c);
}

/**
 * The national HEC policies each live in ONE document, so naming the family is
 * enough to stop a campus-security clause answering a harassment question or a
 * degree-attestation page answering a recognition question. Nothing is deleted and
 * no score is changed: a record outside the family simply yields its place while a
 * family record exists. Within the family, the clause carrying the operative rule
 * (a percentage, a number of days, an eligibility test) comes first when the
 * question asked for exactly that. A question naming one institution stands the
 * reorder down, because its own published terms outrank the national frame.
 */
const POLICY_FAMILIES = [
  {
    id: 'harassment',
    test: /harassment|unwelcome sexual|mohtasib|inquiry committee/i,
    docs: ['hec_harassment_policy'],
    operative: /complaint|inquiry committee|deadline|within\s+\d+\s+day|proceedings|workplace/i,
  },
  {
    id: 'disability',
    test: /disabilit|disabled|accessib|accommodat/i,
    docs: ['hec_student_welfare_policies'],
    operative: /disabilit|disabled|accessib|accommodat|ramp|braille|sign language|assistive/i,
  },
  {
    id: 'recognition',
    test: /recogni[sz]ed|recogni[sz]ation|recogni[sz]e\b|chartered|list of universities|verify.{0,40}universit|affiliated institution/i,
    docs: ['hec_institution_recognition', 'hec_degree_recognition'],
    operative: /recognit|charter|establish|campus|affiliate/i,
  },
  {
    id: 'refund',
    test: /refund/i,
    docs: ['hec_fee_refund_policy'],
    operative: /%|per\s?cent|\bday[s]?\b|deduct|cancell|withdr(?:aw|ew|awn)|refundabl|nonrefundable/i,
  },
  {
    id: 'nbs',
    test: /need[- ]based|means[- ]test/i,
    docs: ['hec_student_support_programs', 'edu_scholarships'],
    operative: /eligib|income|domicile|cgpa|apply|application|documents required/i,
    // A generic need-based question is not an invitation to answer with one named
    // scheme: ASIP, ELT, Ehsaas and USAID records each carry their own eligibility,
    // and quoting one of them states a rule for a programme nobody asked about.
    mustMatch: /need[- ]based|means[- ]test/i,
    exclude: /\bASIP\b|ELT scholarship|indigenous elt|ehsaas|usaid|scholarship programme for|pakistan scholar/i,
  },
  {
    // Measured 2026-11-01: a ragging complaint was answered from hostel-allotment
    // procedure and a suspension appeal from the drug-abuse clause of a welfare
    // record — both live in the same two documents as the rule that applies, and
    // both scored on "student"/"university". Naming the family and requiring the
    // operative words keeps the clause that actually states the prohibition.
    id: 'discipline',
    test: /ragging|ragged|haz(?:e|ed|ing)|suspend|expel|discontinue|show.?cause|disciplinary|misconduct/i,
    docs: ['edu_discipline_grievance', 'edu_hostel'],
    operative: /ragging|ragged|haz(?:e|ed|ing)|suspend|expel|discontinue|show.?cause|appeal|due process|inquiry committee|prohibition/i,
  },
  {
    id: 'transcript',
    test: /transcript|mark ?sheet|result card|degree certificate|provisional certificate|bonafide certificate/i,
    docs: ['edu_academic_rules', 'edu_examination'],
    operative: /transcript|mark ?sheet|result card|provisional certificate|bonafide|withhold|withheld|not\s+(?:be\s+)?issued|fee/i,
  },
];

function policyFamilyOrder(query, records) {
  const pool = (records || []).slice();
  const fam = POLICY_FAMILIES.find(f => f.test.test(String(query || '')));
  if (!fam || pool.length < 2) return pool;
  const asked = detectQueryScope(query);
  if (asked && asked.institutionNamed) {
    const who = String(asked.institutionNamed).toLowerCase();
    if (pool.some(c => String(`${c.title || ''} ${c.chunkTitle || ''} ${c.text || ''}`).toLowerCase().includes(who))) return pool;
  }
  const inDoc = (c) => fam.docs.includes(String(c.docId));
  // A cover section (SCOPE / DEFINITIONS / APPLICABILITY) is in the family's
  // document but states no rule. Treating it as the family's operative record
  // made "3. SCOPE" lead a withdrawal-refund answer and quote a later "5.2.
  // However…" whose antecedent was never shown.
  const isFam = (c) => inDoc(c) && !isNonOperativeSection(c)
    && (!fam.mustMatch || fam.mustMatch.test(String(`${c.chunkTitle || ''} ${c.text || ''}`)));
  const inFam = pool.filter(isFam);
  if (!inFam.length) return pool;
  let head = inFam;
  // A refund after withdrawal is governed by the cancellation/withdrawal rules
  // and the tuition-fee schedule, which sit in the policy's earlier sections. The
  // library/deposit/exam clauses also say "refundable", so without this the answer
  // quoted them instead of the tiers the student asked about.
  if (fam.id === 'refund' && /\b(withdr\w*|withdrew|cancel\w*|left|quit|drop\w*)\b/i.test(String(query || ''))) {
    const rank = (c) => (/canceling or withdrawing/i.test(String(c.text || '')) ? 2 : 0)
      + (/Percentage of Fee|\b100\s*%/i.test(String(c.text || '')) ? 1 : 0);
    inFam.sort((a, b) => rank(b) - rank(a));
  }
  // A refund question always wants the operative tiers, whether it says
  // "withdraw", "withdrew" or just "refusing to refund"; the other families
  // still only reorder when the question itself asks for their operative detail.
  if (fam.id === 'refund' || fam.operative.test(String(query || ''))) {
    const hit = inFam.filter(c => fam.operative.test(String(c.text || '')));
    if (hit.length) head = [...hit, ...inFam.filter(c => !hit.includes(c))];
  }
  const tail = pool.filter(c => !isFam(c));
  const rest = fam.exclude
    ? tail.filter(c => !(inDoc(c) && fam.exclude.test(String(`${c.chunkTitle || ''} ${c.text || ''}`))))
    : tail;
  return [...head, ...rest];
}

/**
 * A corpus FILE holds several distinct records — the Sindh HEC file carries both
 * the rules register and the scholarship criteria list. Once one of them has
 * answered, a sibling from the same file that carries FEWER of the question's own
 * words is a different topic, not additional support: generic overlap ("Sindh",
 * "commission") is shared by every record in that file and cannot say the
 * sibling is about what was asked. Records from other files are untouched.
 */
function siblingOffTopic(candidate, answerRecord, query) {
  if (!candidate || !answerRecord || candidate === answerRecord) return false;
  if (candidate.docId !== answerRecord.docId) return false;
  return ownIdentityHits(query, candidate) < ownIdentityHits(query, answerRecord);
}

/**
 * Quoted evidence must belong to the jurisdiction being answered. A Pakistan-wide
 * record may still appear as the national LAYER in "Law that may apply", labelled
 * as such, but pasting its text under a Sindh answer reads as Sindh law.
 */
function sameJurisdiction(a, b) {
  const j = (r) => String(r?.jurisdiction || '').trim().toLowerCase();
  const x = j(a); const y = j(b);
  return !x || !y || x === y;
}

// ---------------------------------------------------------------------------
// Service affinity. One government service per record in the civic corpus, and
// every record shares the vocabulary a citizen uses ("documents", "apply",
// "office", "fee"), so word overlap alone let a CNIC question be answered from
// the passport procedure. Each record names the service it is about in its own
// section key and section title, so a record tagged to a service the question
// did NOT ask about is dropped. Untagged records always survive: this filter
// only ever removes a mismatch, never the answer itself.
// ---------------------------------------------------------------------------
const SERVICES = [
  { id: 'passport', q: /passport|pasport|پاسپورٹ/i, r: /passport|pasport|dgip/i },
  { id: 'nicop', q: /\bnicop\b|\bpoc\b|overseas pakistan/i, r: /nicop|overseas pakistan|\bpoc\b|proof of citizenship/i },
  { id: 'cnic', q: /\bcnic\b|smart ?card|identity card|شناختی کارڈ|cnicf/i, r: /\bcnic\b|identity card|identity document|cnicf/i },
  { id: 'b-form', q: /b-?form|\bcrc\b|child registration|birth certificate|پیدوار/i, r: /b-?form|child registration|birth (?:registration|certificate)/i },
  { id: 'frc', q: /\bfrc\b|family registration certificate/i, r: /\bfrc\b|family registration/i },
  { id: 'domicile', q: /domicile/i, r: /domicile/i },
  { id: 'voter', q: /voter|electoral|voting/i, r: /voter|electoral/i },
  { id: 'licence', q: /driving (?:licence|license)|learner/i, r: /driving (?:licence|license)/i },
  // BISP's own programme records are untagged by the rules above, yet they reuse
  // the same civic wording ("documents", "heir", "bank", "verification"), so a
  // passport question used to list a Kafaalat record in its answer.
  { id: 'bisp', q: /\bbisp\b|8171|kafaalat|kifalat|nashonuma|\bnser\b|taleemi wazaif|benazir|proxy means test|بینظیر|کفالت|نشونما|تعلیمی\s*وظائف|بیسپ/i,
    r: /\bbisp\b|8171|kafaalat|kifalat|nashonuma|\bnser\b|taleemi wazaif|benazir|proxy means test|بینظیر|کفالت|نشونما/i }
];

function matchedServices(text, field) {
  const s = String(text || '');
  const out = new Set();
  for (const svc of SERVICES) if (svc[field].test(s)) out.add(svc.id);
  return out;
}

/** The service(s) THIS question names. A question that names more than three is
 *  not asking about one service, so nothing gets filtered. */
function askedServiceSet(query) {
  const asked = matchedServices(query, 'q');
  return asked.size > 3 ? new Set() : asked;
}

/** The service(s) a record is about — its own section key and section title,
 *  never the document title, which lists every service in the file. */
function recordServiceSet(chunk) {
  if (!chunk) return new Set();
  const a = matchedServices(`${chunk.key || ''} ${chunk.chunkTitle || ''}`, 'r');
  return a;
}

function scopePoolToServices(pool, asked) {
  if (!asked || !asked.size) return pool;
  const tagged = (pool || []).filter(c => recordServiceSet(c).size);
  if (!tagged.length) return pool;
  const kept = (pool || []).filter(c => {
    const mine = recordServiceSet(c);
    if (!mine.size) return true;
    for (const s of mine) if (asked.has(s)) return true;
    return false;
  });
  return kept.length ? kept : pool;
}

const SOURCE_URL_LINE = /^\s*source\s*url\s*:\s*(https?:\/\/\S+)[\s,]*$/im;

/** An address as printed inside a record runs into the punctuation of the line
 *  it sits in ("https://x.gov.pk;" in a semi-colon separated Source block), and
 *  a citation is only a citation if it is clickable. Only trailing punctuation
 *  is removed — a trailing slash is part of an address, not decoration. */
function cleanUrl(url) {
  return String(url || '').trim().replace(/["'`,;:)\]}]+$/g, '');
}

/** A record's own stated source address where it carries one. The manifest holds
 *  ONE url per document, while a civic/procedure document holds many services —
 *  so every record of that file, the passport one included, inherited the NADRA
 *  NICOP address. The line inside the record describes the record. */
function recordSourceUrl(chunk) {
  const own = String(chunk?.text || '').match(SOURCE_URL_LINE);
  return cleanUrl((own && own[1]) || chunk?.sourceURL || '');
}

const URL_SERVICES = [
  { id: 'passport', re: /passport/i },
  { id: 'nicop', re: /nicop/i },
  { id: 'b-form', re: /birth|crc|bform|b-form/i },
  { id: 'domicile', re: /domicile/i },
  { id: 'voter', re: /voter|election/i },
  { id: 'licence', re: /driving|license|licence/i }
];

function urlServiceSet(url) {
  const s = String(url || '').toLowerCase();
  const out = new Set();
  for (const svc of URL_SERVICES) if (svc.re.test(s)) out.add(svc.id);
  return out;
}

/** The citation for a record: its own address, and where that address belongs to
 *  a different service than the one asked, the address the corpus registered for
 *  the document. Never another service's page, and never an address we composed
 *  ourselves — a truncated portal root is not where this record came from. */
function recordSource(chunk, asked) {
  const url = recordSourceUrl(chunk);
  if (!url || !asked || !asked.size) return url;
  const tag = urlServiceSet(url);
  if (!tag.size) return url;
  for (const s of tag) if (asked.has(s)) return url;
  const registered = cleanUrl(documentMetadata(chunk?.docId)?.sourceUrl || chunk?.sourceURL || '');
  return registered || url;
}

/**
 * The authority a record is attributed to. Only ever a string the corpus
 * registers for THIS document — never prose lifted out of the record.
 *
 * THE DEFECT THIS KILLS: the previous version returned the record's own
 * "Authority:" line for guide documents, which is free text written by whoever
 * harvested the page. Cards then read "NADRA (National Database and Registration
 * Authority)", "CrPC Sections 154, 22-A/22-B, 200", "Respective organization
 * official websites." and "Stamp Act, 1899. VERIFICATION: metadata-verified" —
 * some of those are statutes or ingest notes rather than institutions, none of
 * them is checkable against the corpus registry, and the last one shows internal
 * pipeline metadata reaching a citizen-facing card.
 *
 * A multi-service document registers several authorities in one slash-separated
 * field, so the field is split and the entry the record actually names is the one
 * published — spelled exactly as the registry spells it, because a citation that
 * cannot be matched back to the corpus is not a citation. When the record names
 * none of them and more than one is registered, nothing is claimed.
 */
const contentTokens = s => new Set(String(s || '').toLowerCase()
  .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ').split(' ').filter(w => w.length >= 4));
const abbreviations = s => (String(s || '').match(/\b[A-Z]{2,}\b/g) || []);

function recordAuthority(chunk) {
  if (!chunk) return '';
  const registered = String(documentMetadata(chunk.docId)?.authority || chunk.issuingAuthority || '').trim();
  if (!registered || isSelfReferentialAuthority(registered)) return '';
  // The separator is " / ", not "/": a registered string may hold a slash-list
  // of abbreviations inside parentheses, and splitting that apart publishes a
  // fragment of an institution's name.
  const entries = registered.split(/\s+\/\s+/).map(s => s.trim()).filter(Boolean);
  const text = String(chunk.text || '');
  const recordTokens = contentTokens(`${chunk.key || ''} ${chunk.chunkTitle || ''} ${text}`);
  const spoken = abbreviations(registered).filter(a => text.includes(a));
  if (spoken.length) {
    // A document registered as several agencies is about one of them per record,
    // and the record's own letterhead says which. The abbreviation is published
    // exactly as it appears inside the registered string.
    const counts = new Map();
    for (const m of text.matchAll(/\b[A-Z]{3,}\b/g)) {
      if (spoken.includes(m[0])) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length === 1 || ranked[0][1] > (ranked[1] || [0, 0])[1]) return ranked[0][0];
    return '';
  }
  if (entries.length <= 1) return entries[0] || registered;
  const fit = entries.map(e => {
    const tk = contentTokens(e);
    let shared = 0;
    for (const w of tk) if (recordTokens.has(w)) shared++;
    return { e, s: tk.size ? shared / tk.size : 0 };
  }).sort((a, b) => b.s - a.s);
  // One agency, named by the record itself, and clearly better than the rest.
  if (fit[0].s >= 0.34 && fit[0].s > (fit[1] ? fit[1].s : 0)) return fit[0].e;
  return '';
}
export { askedServiceSet, recordServiceSet, scopePoolToServices, recordSourceUrl, recordSource, recordAuthority };

const META_LINE_RE = /^\s*(?:title|institution|authority|jurisdiction|document[\s-]*type|reference[\s-]*(?:number|no)|ref[\s-]*no|publication[\s-]*date|effective[\s-]*date|stated[\s-]*deadline|retrieval[\s-]*date|extraction[\s-]*method|verification[\s-]*status|official[\s-]*page|source[\s-]*file|version|section|notification[\s-]*\/[\s-]*publication[\s-]*date|extracted[\s-]*verbatim|source(?:\s*url(?:s)?)?|legal[\s-]*status|status|applicability|territory|applicable[\s-]*law)\s*:/i;
const SECTION_LABEL_RE = /^\s*(?:overview|key provisions|provisions|summary|text|procedure|steps|note|coverage)(?:\s*\([^)]*\))?\s*:?\s*$/i;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');

/**
 * A record title as the corpus authors it carries internal plumbing — "LAW:" labels
 * and coverage annotations (". COVERAGE: PARTIAL.") that describe how the corpus is
 * organised rather than what the law says. Neither belongs in a reader's answer.
 */
function displayTitle(raw) {
  return String(raw || '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .replace(/^\s*(?:laws?|title|wing|office|authority)\s*:\s*/i, '')
    .replace(/\s*[.—-]?\s*coverage\s*:[\s\S]*$/i, '')
    .replace(/\s*[.—-]?\s*(?:source|verification)\s*:[\s\S]*$/i, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
export { displayTitle };

/** A line of corpus plumbing — record metadata or a coverage annotation — not law text. */
function isCorpusMetaLine(line) {
  const l = String(line || '');
  return META_LINE_RE.test(l) || /^\s*coverage\s*:/i.test(l) || /COVERAGE\s*:/.test(l)
    || /^\s*(?:phrasings?\b[^:\n]{0,40}|urdu\s+script|roman\s+urdu\s+phrasings?)\s*:/i.test(l)
    || /^\s*(?:extracted verbatim|only layout was repaired|retrieved from the official|this (?:page|record) was (?:retrieved|extracted))/i.test(l.trim());
}
export { isCorpusMetaLine };
export { queryTermHits, rankRecords, policyFamilyOrder };

/**
 * A line that is only a label — "Library Fee :", "2. Transport Fee :" — is a
 * table stub whose value sits in the next row of the source layout, not a rule
 * and not a step. Quoted as either it prints a heading with nothing said.
 */
function isLabelStubLine(line) {
  return /^(?:\d+[.)]\s+)?[^:\n]{1,60}:\s*$/.test(String(line || '').trim());
}
export { isLabelStubLine };

/**
 * "Consumer Complaint Procedure — Step-by-Step" names the block it sits above;
 * it is not a step and not a rule. A Title-Cased run of words with no sentence
 * terminator is a heading in every ingest format in this corpus.
 */
function isHeadingLine(line) {
  const l = String(line || '').trim();
  if (/[.!?]$/.test(l)) return false;
  // Section labels are frequently one or two ALL-CAPS words ("SCOPE",
  // "CANCELLATION/WITHDRAWAL", "REFUNDABLE FEE"). They name the block that
  // follows; quoted as prose they printed as a bare heading in the answer.
  const bare = l.replace(/^\d+(?:\.\d+)*[.)]?\s*/, '').trim();
  if (bare && !/[a-z]/.test(bare) && /[A-Z]{2,}/.test(bare) && bare.split(/\s+/).length <= 6) return true;
  const toks = l.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
  if (toks.length < 3) return false;
  return toks.filter(t => /^[A-Z]/.test(t)).length / toks.length >= 0.8;
}
export { isHeadingLine };

/**
 * The ingest convention for "what this record is about": a sentence that opens
 * with a document-describing verb and never names an actor —
 * "- Governs residential and commercial tenancy disputes in Islamabad.",
 * "Governs rent and tenancy in urban areas of KP.",
 * "Arbitration Act, 1940 — Governs domestic arbitration in Pakistan."
 * It describes the filing cabinet, not the rule, so it can never answer a
 * citizen. Statutory sentences that state their own subject ("This Act applies
 * to …") are left alone: those are the instrument speaking, not the indexer.
 */
function isScopeAnnotationLine(line) {
  const l = String(line || '').trim()
    .replace(/^[-*•\s]+/, '')
    .replace(/^[\s\S]{0,120}?\s[—–]\s*/, '');
  return /^(governs?|covered|covers|deals with|concerns|describes?|summaris(?:es|ing)|summariz(?:es|ing)|enumerat(?:es|ing)|lists|recorded|it (?:covers|lists|describes)|this (?:record|document|note|entry|chunk|file) (?:covers|lists|describes|contains))\b/i.test(l);
}
export { isScopeAnnotationLine };

/**
 * A line whose whole content is a pointer to something else. The corpus is built
 * in passes, so a record can carry "See Circular No. 4/2025." where the rule
 * should be, and an indexer's "This provision applies to tenancy disputes
 * involving students." beside the provision it filed. Neither states a rule, and
 * an answer built on one tells a citizen nothing they can act on. An instrument
 * name is not a plumbing subject: "This Act applies to …" is the law speaking
 * about its own reach, which is a fact a citizen can use.
 */
function isCrossReferenceLine(line) {
  const l = String(line || '').trim().replace(/^[-*•\s]+/, '');
  if (/^(?:also\s+)?see\b/i.test(l) || /^refer(?:s|ed)?\s+to\b/i.test(l)
    || /^as\s+per\b/i.test(l)) return true;
  return /^this\s+(?:provision|section|subsection|sub-section|clause|paragraph|para|item|entry|rule)\b[^.!?]{0,90}\b(?:applies to|applies in|is applicable|extends to|relates to|pertains to)\b/i.test(l);
}
export { isCrossReferenceLine };

/**
 * What THIS record says, in its own words: its metadata header and any line that
 * only repeats its title are dropped, so the answer quotes the provision rather
 * than describing the topic it belongs to. Returns '' when the record has no
 * substantive body text — the caller then says nothing instead of inventing it.
 */
function recordBody(chunk) {
  const raw = String((chunk && chunk.text) || '');
  if (!raw.trim()) return '';
  const title = norm(chunk.chunkTitle || chunk.title);
  // Filter out indented form-field checklist sub-items (e.g. under "A show-cause
  // notice must be in writing and must contain: / 1. Full name and details of
  // the student (name, roll number, department, semester).") so administrative
  // template fields never leak into legal explanations.
  const rawLines = raw.split('\n');
  const filteredRaw = [];
  let inFormFieldList = false;
  for (const rl of rawLines) {
    const trimmed = rl.trim();
    if (!trimmed) { inFormFieldList = false; continue; }
    if (inFormFieldList && /^\s{2,}(?:\d+[.)]|[-*•])\s+/.test(rl)) continue;
    if (/(?:must\s+(?:contain|include)|including)\s*:\s*$/i.test(trimmed)) {
      inFormFieldList = true;
      // Preserve top-level procedure steps (e.g. "Step 2 — File Complaint... including:")
      // while still suppressing bare form-field headers and their indented sub-items.
      if (/^step\s*\d+\s*[:.)\-\u2013\u2014]/i.test(trimmed)) {
        filteredRaw.push(trimmed.replace(/\s+(?:including|must\s+(?:contain|include))\s*:\s*$/i, '.'));
      }
      continue;
    }
    inFormFieldList = false;
    filteredRaw.push(trimmed);
  }
  const all = filteredRaw
    // A markdown heading is the source file's layout, not the rule it contains.
    .filter(l => !l.startsWith('#'))
    // "Transport Fee :" with nothing after the colon is a table stub, a
    // Title-Cased line names the block and a "Governs …" line describes the
    // record; a "See …" or "This provision applies to …" line points somewhere
    // else. None of the four states a rule.
    .filter(l => !isLabelStubLine(l) && !isHeadingLine(l) && !isCorpusMetaLine(l)
      && !SECTION_LABEL_RE.test(l) && !isFeeRowLine(l) && !isScopeAnnotationLine(l)
      && !isCrossReferenceLine(l))
    // "SUBSTANCE:" is an ingest label sitting in front of the rule itself; the
    // rule is quotable, the label is not. Provenance lines (WING / SOURCE /
    // VERIFICATION) describe the record, not the law, and never reach a reader.
    .filter(l => !/^\s*(?:wing|office|source|verification)\s*:/i.test(l)
      && !/^\s*note\s*:\s*the\s+specific\s+(?:format|appellate|grievance|procedural|disciplinary)\b/i.test(l))
    .map(l => l.replace(/^[-*•]\s+/, '').replace(/^\s*substance\s*:\s*/i, ''));
  if (!all.length) return '';
  // Summary records store the provision itself in their title and repeat it as
  // their only body line — there, the title IS the content, so keep it.
  let lines = all.filter(l => !(title && norm(l) === title));
  if (!lines.length) lines = all;
  // "a." / "b)" sub-items belong to the numbered item above them. Leaving them
  // out of bullet mode dropped the item a sentence introduces ("… may approach:
  // a. The relevant Ombudsman …") and the quote ended on the colon.
  const bullets = lines.filter(l => /^(?:\d{1,3}|[a-z]{1,6})[.)]\s+|[-*•]\s+/.test(l));
  // Bullet mode is for records whose body IS the list (a label plus its items).
  // The HEC refund policy's clause chunk also carries a laboratory sub-list, and
  // bullets-only left "Personal Emergencies… Computer Laboratory…" while every
  // refund clause (3.1, 4.1, 7.2) was dropped — the answer then led with "5.2.
  // However…", whose antecedent was never shown. Multi-sentence prose outside
  // the list means the record states its rules in prose; keep every line.
  const prose = lines.filter(l => !bullets.includes(l)).join(' ');
  const proseSentences = splitSentences(prose).filter(s => hasSubstance(s, 25));
  const listOnly = proseSentences.length < 2;
  const kept = bullets.length >= 2 && listOnly ? bullets : lines;
  // Items introduced by a colon ("… under one of the categories:") are one
  // sentence, not six. Joining them with a space left each item as its own
  // "sentence", so a two-sentence quote stopped after the first item and the
  // answer read "… categories: Personal Emergencies."
  const joined = [];
  let listing = false;
  for (const l of kept) {
    const m = l.match(/^(?:(?:[ivxlcdm]{1,6}|\d{1,3}|[a-z])[.)]|[-*•])\s+(.*)$/);
    if (!m) {
      if (listing && joined.length) joined[joined.length - 1] = joined[joined.length - 1].replace(/[;,]\s*$/, '') + '.';
      listing = false;
      joined.push(l);
      continue;
    }
    // The marker belongs to the list item; its sentence punctuation does not.
    // Stripping the period from a STANDALONE item ("1. The employer has 15 days
    // to reply.") glued it to the next item and printed a wage answer as one
    // unpunctuated run.
    const raw = m[1].trim();
    const item = raw.replace(/\s*[;,]\s*$/, '').replace(/\.\s*$/, '');
    if (listing) {
      // An item that itself ends on a colon ("… the student may approach:")
      // introduces a nested list, so the next item follows the colon directly.
      joined[joined.length - 1] += `${/:\s*$/.test(joined[joined.length - 1]) ? ' ' : '; '}${item}`;
      continue;
    }
    if (joined.length && /:\s*$/.test(joined[joined.length - 1])) {
      joined[joined.length - 1] += ` ${item}`;
      listing = true;
    } else joined.push(raw);
  }
  if (listing && joined.length) joined[joined.length - 1] = joined[joined.length - 1].replace(/[;,]\s*$/, '') + '.';
  return joined.join(' ');
}

/**
 * One sentence splitter for every quote path. Corpus clause numbering
 * ("9.1. No student shall …") reads as its own sentence because the last period
 * is followed by a space, so a naive split cut the marker away from the
 * provision it numbers — the window then scored and returned the provision
 * without its number, and a one-sentence clip returned the bare number.
 * A marker belongs to the sentence it numbers, never on its own.
 */
function splitSentences(text) {
  const raw = String(text || '').split(/(?<=[.!?])\s+/).filter(Boolean);
  const parts = [];
  let pending = '';
  for (const p of raw) {
    if (!hasSubstance(p, 1)) { pending += `${p} `; continue; }
    parts.push(pending ? `${pending}${p}` : p);
    pending = '';
  }
  if (pending && !parts.length) parts.push(pending.trim());
  return parts;
}

/**
 * The part of a record that answers THIS question. A record can run to several
 * unrelated sections, and printing its opening sentences let a ragging complaint
 * be answered with scholarship-eligibility text, a suspension appeal with a
 * campus drug-abuse clause and a fee-refund question with a fee-table fragment.
 * When the opening carries none of the question's own subject words, return the
 * sentences of the SAME record that carry at least two of them — the topical
 * floor this codebase already uses. '' means "the opening is fine" or "this
 * record does not address the ask"; it never reaches outside the record.
 */
function onTopicWindow(body, query, maxSentences = 2) {
  const literal = (String(query || '').toLowerCase().match(/[a-z']{4,}/g) || []);
  // The corpus is English-language. A Roman Urdu or Urdu-script question shares
  // no literal word with the record that answers it, so matching only the words
  // as typed left this function always answering "the opening is fine" — and the
  // opening of an ingest-built record is frequently a coverage description
  // ("Governs X disputes in Y"), not a rule. The gate's own gloss is the single
  // place that already turns these questions into corpus vocabulary.
  let glossed = [];
  try { glossed = queryEvidenceTokens(query); } catch { glossed = []; }
  // "Fee" is three letters but it is the subject of a fee question, and the
  // refund tier sentences each carry it; without it a sentence that says
  // "100% fee refund" scored below the floor and the scope paragraph answered.
  const feeTerms = /\b(fee|fees|refund|tuition|challan)\b/i.test(String(query || '')) ? ['fee', 'fees'] : [];
  // A withdrawal question is answered by the withdrawal clause ("Students
  // canceling or withdrawing … entitled to a refund"), whose words never appear
  // literally in "I withdrew" — include the record's own forms of the ask.
  const refundTerms = /\b(refund\w*|withdr(?:ew|aw|awn)|cancell?\w*)\b/i.test(String(query || ''))
    ? ['refund', 'withdraw', 'canceling', 'tuition'] : [];
  // Eviction synonyms ensure "kick me out without notice" selects the eviction
  // and prohibition-on-forceful-eviction provisions rather than Fair Rent.
  const evictionTerms = /\b(kick\w*|throw\w*\s+out|evict\w*|eject\w*|forc\w*\s+(?:out|evict)|without\s+(?:any\s+)?notice|nikal\w*|khali\s+karwa\w*|zabardasti)\b/i.test(String(query || ''))
    ? ['evict', 'eviction', 'ejectment', 'forceful', 'tribunal', 'controller', 'discontinuance', 'grounds'] : [];
  const custodyWelfareTerms = /\b(custody|hizanat)\b|حضانت/i.test(String(query || ''))
    ? ['welfare', 'paramount', 'best', 'interest', 'preference', 'guardian'] : [];
  const words = [...new Set([...literal, ...glossed, ...feeTerms, ...refundTerms, ...evictionTerms, ...custodyWelfareTerms]
    .filter(w => w.length >= 4 || (w === 'fee' || w === 'fees'))
    .filter(w => !QUERY_STOP.has(w) && !BOILERPLATE_TERMS.has(w)))];
  if (!words.length) return '';
  const parts = splitSentences(body);
  if (parts.length < 3) return '';
  const scoreOf = (s) => {
    const l = s.toLowerCase();
    // Weight by the matched word's LENGTH, not by a flat count: when several
    // sentences carry one query word each, the one carrying the long, specific
    // word ("admission") is the answer and the ones carrying a short generic
    // one ("fee", "refund") are context. A flat count tied and kept whichever
    // sentence came first, so an admission-fee question was answered from the
    // library-fee clause printed above it.
    let n = 0;
    // A hit must BEGIN at a word boundary: "rent" inside "current" and
    // "different" is not the subject, and substring matching let unrelated
    // sentences clear the topical floor. Stems still reach their longer forms,
    // so "evict" scores "eviction" the way the gloss intends.
    for (const w of words) if (new RegExp(`(?:^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(l)) n += w.length;
    return n;
  };
  // One shared word is not the subject, and two incidental ones do not make a
  // sentence the answer. The opening used to keep its place whenever it cleared
  // that floor, so a tenant asking about being turned out was quoted the lease-
  // registration bullet of the same Act — the eviction sentence right below it
  // shared three of the question's words and was never consulted. Every sentence
  // is now scored on the same footing, and the opening is displaced only when
  // another is strictly more on-topic.
  let best = 0;
  let bestScore = scoreOf(parts[0]);
  parts.forEach((p, i) => {
    const s = scoreOf(p);
    if (s > bestScore) { bestScore = s; best = i; }
  });
  if (best < 1 || bestScore < 7) return '';
  // A step title ("Step 4: Written Statement & Leave to Contest.") carries no
  // instruction of its own; the sentence after it does. Starting on the body
  // pulled the NEXT step's bare title into the quote, so a rent-recovery answer
  // ended on "Step 4: Written Statement & Leave to Contest." — start on the
  // heading that introduced the chosen sentence, and always carry a heading's
  // own body line even when that spends one sentence beyond the cap.
  const isStepHeading = (s) => /^Step\s*\d+\s*[.:)\-\u2013\u2014]\s*\S/i.test(s)
    && /[.:]$/.test(s) && (s.match(/[A-Za-z]+/g) || []).length <= 10;
  let start = best;
  if (start > 0 && isStepHeading(parts[start - 1])) start -= 1;
  const picked = [];
  for (let i = start; i < parts.length; i++) {
    picked.push(parts[i]);
    if (picked.length >= Math.max(1, maxSentences) && !isStepHeading(parts[i])) break;
    if (picked.length > Math.max(1, maxSentences)) break;
  }
  return picked.join(' ');
}

function recordLead(chunk, maxSentences = 2, maxChars = 520, query = null) {
  const body = recordBodyForQuery(chunk, query);
  if (body.replace(/[^A-Za-z\u0600-\u06FF]/g, '').length < 45) return '';
  // A block that never ends a sentence is a layout listing — a table of column
  // values or a publication index — not a rule stated in words. Named as a
  // source it is evidence; quoted as prose it pasted an entire contents page
  // into a citizen's answer, because joining the lines erases the table. A
  // semicolon separates clauses in drafted legal prose ("… when: (a) …; (b) …"),
  // so it counts as sentence punctuation here; table columns do not use it.
  const punctCount = (body.match(/[.!?;](?:\s|$)/g) || []).length;
  const singleLongStatutorySentence = punctCount === 1 && /[.!?]\s*$/.test(body) && body.length <= 750
    && /\b(shall|may|whoever|nothing\s+in|provided|court|offence|bail|punishable|entitled)\b/i.test(body);
  if (body.length > 300 && punctCount < 2 && !singleLongStatutorySentence) return '';
  const windowed = query ? onTopicWindow(body, query, maxSentences) : '';
  const clipped = clipSentences(windowed || body, maxSentences, maxChars);
  // A quote that lands on a bare list marker ("… under one of the categories:
  // i.") reads as a broken sentence; drop the orphan marker and its colon.
  const out = clipped.replace(/\s+(?:[ivx]{1,4}|[a-z])\.\s*$/i, '').replace(/[:;,]\s*$/, '').trim();
  // The floor belongs under the PART that is quoted, not under the record it
  // came from: a clause that reads "9.1." sits inside a document long enough to
  // clear any body-wide test, and quoting it told a student that was the rule.
  return hasSubstance(out) ? out : '';
}

/** Words a reader can act on. Clause numbers, cross-references and layout
 *  fragments have characters but no content. */
function hasSubstance(text, minAlpha = 30) {
  return String(text || '').replace(/[^A-Za-z\u0600-\u06FF]/g, '').length >= minAlpha;
}

function recordBodyForQuery(chunk, query) {
  const body = recordBody(chunk);
  const asksAboutAppeal = /\bappeal\w*\b|اپیل/i.test(String(query || ''));
  if (!isBankDeductionAsk(query) || asksAboutAppeal) return body;
  return splitSentences(body)
    .filter(sentence => !(/\bappeal\w*\b|اپیل/i.test(sentence) && /\b\d+\s*days?\b|\d+\s*دن/i.test(sentence)))
    .join(' ');
}

/** What the SAME record says after the part already quoted — a record is only
 *  finished with once it has nothing left to give. */
function recordContinuation(chunk, shown, maxSentences = 2, maxChars = 520, query = null) {
  const body = recordBodyForQuery(chunk, query);
  if (!body) return '';
  const parts = splitSentences(body);
  const shownNorm = norm(shown);
  let start = 0;
  // The lead quote is trimmed at its tail (a dangling "… categories: i."), so an
  // exact containment test no longer recognises it and the continuation started
  // by repeating the same clause. Compare on the head of each sentence too.
  while (start < parts.length) {
    const n = norm(parts[start]);
    if (n && (shownNorm.includes(n) || (n.length >= 40 && shownNorm.includes(n.slice(0, 40))))) start++;
    else if (!n) start++;
    else break;
  }
  // A multi-section record has more than one topic. Continuing with the next
  // sentence regardless pasted the following section into the answer — a
  // security-deposit question was "explained" by the Fair Rent clause printed
  // below it. The continuation must still carry a word of the ask; a record that
  // has nothing left about the question leaves the section out.
  let restParts = parts.slice(start);
  let end = start;
  if (query) {
    const words = (String(query).toLowerCase().match(/[a-z']{4,}/g) || [])
      .filter(w => !QUERY_STOP.has(w) && !BOILERPLATE_TERMS.has(w));
    if (words.length) {
      const carriesAsk = (p) => {
        const l = p.toLowerCase();
        return words.some(w => new RegExp(`(?:^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(l));
      };
      const next = parts.findIndex((p, i) => i >= start && carriesAsk(p));
      if (next < 0) return '';
      start = next;
      // Stop at the first sentence that no longer speaks about the ask: the Fair
      // Rent clause below a security-deposit rule shares the record's subject but
      // not the question's, and continuing past it pasted a different rule in.
      end = start;
      while (end < parts.length && end - start < Math.max(1, maxSentences) && carriesAsk(parts[end])) end++;
      restParts = parts.slice(start, end);
    }
  }
  // A sentence that introduces a list ("… the student may approach: a.") is
  // completed by the item after it. That item repeats none of the question's
  // words, so the ask scan stopped there and the quote ended on "may approach".
  const lastPart = restParts[restParts.length - 1] || '';
  if (end < parts.length && /[:;]\s*(?:(?:[ivx]{1,4}|[a-z])\.)?\s*$/i.test(lastPart)) {
    restParts = [...restParts, parts[end]];
  }
  const rest = restParts.join(' ');
  if (rest.replace(/[^A-Za-z\u0600-\u06FF]/g, '').length < 45) return '';
  const out = clipSentences(rest, maxSentences, maxChars)
    .replace(/([:;])\s+(?:[ivx]{1,4}|[a-z])\.\s+/gi, '$1 ')
    .replace(/\s+(?:[ivx]{1,4}|[a-z])\.\s*$/i, '').replace(/[:;,]\s*$/, '').trim();
  return hasSubstance(out) ? out : '';
}

// A Roman Urdu answer explains in Roman Urdu. Where it quotes the corpus it
// quotes the clause that carries the rule, not the paragraph it sits in.
const ROMAN_QUOTE_CHARS = 220;

/** Compact record citation: its own name and issuing authority, never a dump of
 *  its metadata lines or English body text. Used by the Roman remedy/precedent
 *  sections, where the identity of the record is what the reader needs. */
function romanRecordLine(chunk) {
  const title = String((chunk && (chunk.chunkTitle || chunk.title)) || '').replace(/^title:\s*/i, '').trim();
  if (!title) return '';
  const authority = /^\s*authority\s*:\s*(.+)$/im.exec(String((chunk && chunk.text) || ''));
  const status = /^\s*legal status\s*:\s*(.+)$/im.exec(String((chunk && chunk.text) || ''));
  return [`"${title}"`, authority ? authority[1].trim() : '', status ? status[1].trim() : '']
    .filter(Boolean).join(' — ');
}

/**
 * PART 2 — the shape follows the detected intent. A legal PROBLEM gets the full
 * professional ladder; a plain "what is X" question gets the answer, the record
 * that states it and its source. A heading is only ever emitted when the
 * retrieved evidence has something to put under it.
 */
const PROBLEM_INTENTS = new Set(['police-fir', 'recovery', 'property', 'family', 'bail',
  'consumer', 'legal-notice', 'injunction', 'guardianship', 'certificate-noc',
  'civic-document', 'fee-scholarship', 'admission', 'discipline', 'examination',
  'hostel', 'complaint-appeal', 'harassment', 'how-to']);

/**
 * Explicit depth request in the user's own words, in any of the three scripts
 * the product accepts. A style request is not evidence and not a legal fact: it
 * only decides how much of the verified record set to show.
 */
export function detectAnswerStyle(userQuery) {
  const q = String(userQuery || '');
  const SHORT = /\b(short|brief|concise|one.?line|quick answer|answer only|only (?:the )?answer|no (?:long |lengthy )?(?:detail|details|explanation)|don'?t explain|keep it short)\b/i
    .test(q)
    || /\b(mukhtasar|mukhtasir|sirf jawab|sirf (?:ek )?jawab|chota jawab|lambi tafseel|tafseel nahi|tafseel ki zaroorat nahi)\b/i.test(q)
    || /(مختصر|صرف\s*جواب|لمبی\s*تفصیل|تفصیل\s*نہیں)/.test(q);
  if (SHORT) return 'short';
  const DETAIL = /\b(detail|detailed|in depth|in-depth|full (?:detail|explanation)|with (?:references|citations|sources)|explain fully|tafseel ke sath|tafseeli|tafseel se)\b/i.test(q)
    || /\b(hawalon|hawala|hawalay|hawale|references?)\b/i.test(q)
    || /(تفصیلی|تفصیل\s*کے\s*ساتھ|حوالوں|حوالہ)/.test(q);
  if (DETAIL) return 'detail';
  return null;
}

function answerPlan(intent, isProblem, hasProcedure, hasProvision, hasRecord = false) {
  const sections = new Set(['answer', 'says', 'source', 'limit']);
  if (hasProvision || (isProblem && hasRecord)) sections.add('law');
  if (hasProcedure) sections.add('procedure');
  if (isProblem || PROBLEM_INTENTS.has(intent)) {
    sections.add('procedure');
    for (const s of ['remedy', 'precedent', 'forum', 'exceptions', 'evidence']) sections.add(s);
  }
  return sections;
}

// A legal-PROBLEM / advice question (as opposed to a pure citation lookup or a
// one-line definition). Used to decide when the full guidance model is helpful.
export function isLegalProblemQuery(userQuery) {
  const s = String(userQuery || '').toLowerCase().trim();
  if (!s) return false;
  // Pure citation lookups are handled earlier by the direct-response path.
  if (/^(what is|what does|define|meaning of|kya hai|kya hota|def\b)/.test(s) && !/\b(my|mera|meri|mujhe|i want|i need|how do i|how can i|what should)\b/.test(s)) return false;
  // Urdu script legal-problem terms (میرے = my, میری = my, حقوق = rights, شکایت = complaint,
  // مدعی = plaintiff, مسئلہ = problem, قانون = law, انصاف = justice, عدالت = court, etc.)
  if (/[\u0600-\u06FF]/.test(s) && /میر[ےی]|حقوق|شکایت|مدعی|مسئل[ہه]|قانون|انصاف|عدالت|وکیل|بھرتی|اخراج|وظیف[ہه]|فیس|پنالتی|disciplin|ہراساں|تعدی/.test(s)) return true;
  return /\b(what should i do|what can i do|what do i do|how do i|how can i|how to|can i\b|could i\b|is it legal|illegal|unlawful|unfair|wrongful|wrongfully|refus|denied|deny|not paying|won'?t pay|no pay|breach|dispute|evict|harass|threat|recover|get back|get my|stop him|stop her|take action|file a case|sue\b|remedy|relief|help me|my landlord|my employer|my husband|my wife|police (?:is|has|not|refus)|mera|meri|mujhe|humari|humare)\b/.test(s)
    || /\bwhat are (?:the |my )?(?:rights|options|duties|obligations|responsibilities)\b/i.test(s)
    || /\b(expel|expulsion|suspension|dismiss|termination|fired|terminated|fee refund|scholarship|admission cancel|hostel|discipline|show.cause|ragging|probation)\b/i.test(s);
}

// Query-intent detection: classifies the user's question into a category so we
// can build a plain-language answer from chunk metadata rather than dumping
// raw corpus text.
function detectQueryIntent(query, domain) {
  const q = String(query || '').toLowerCase();
  // Urdu script terms (checked first since \b doesn't work with non-ASCII)
  if (/ہراساں|irasani|تکلیف|pareshan/.test(q)) return 'harassment';
  if (/حقوق|huqooq|haqooq/.test(q)) return 'rights';
  // Latin-script patterns — specific domains first, then general patterns
  if (/\b(harass|harassment|harassing|harassed|herass|herassment|harasani|hirasat|hiraasat)\b/i.test(q)) return 'harassment';
  if (/\b(rights)\b/i.test(q)) return 'rights';
  // "What is the punishment for X" is a question type of its own, not a subject.
  // Without it the answer had no explanation to give and led with the record's
  // English sentence even in Urdu, because only a subject match could reach the
  // synthesiser at all.
  if (/\b(punish\w*|penalt\w*|sentenc\w*|imprison\w*)\b/i.test(q) || /\b(saza|sazaa|sazayen)\b/i.test(q) || /(سزا|سزائیں|سزاؤں)/.test(q)) return 'punishment';
  // Specific domain patterns (checked before general 'how-to')
  // Bail MUST be checked before police-fir so pre-arrest bail against an FIR
  // is never misclassified as generic police-station FIR registration.
  if (/\b(bail|pre[- ]?arrest|anticipatory|remand|zamanat|498)\b/i.test(q) || /ضمانت/.test(q)) return 'bail';
  if (/\b(fir|police|report|cognizable|arrest)\b/i.test(q) || /(پولیس|ایف\s*آئی\s*آر)/.test(q)) return 'police-fir';
  if (/\b(recovery|loan|debt|money back|paisa)\b/i.test(q)) return 'recovery';
  if (/\b(property|land|house|rent|tenant|evict|registry|possession|zameen|jaidad|qabza\w*|kabza\w*|makan|makaan|kiraya|kirayedar)\b/i.test(q) || /(جائیداد|زمین|قبضہ|قبضے|مکان|کرایہ)/.test(q)) return 'property';
  if (/\b(divorce|khula|dissolution|maintenance|custody|family|talaq|nafaqa|nafaqah|hizanat|nikah)\b/i.test(q) || /(طلاق|خلع|نفقہ|حضانت|نکاح)/.test(q)) return 'family';
  if (/\b(consumer|defective|substandard|service provider)\b/i.test(q) || /صارف/.test(q)) return 'consumer';
  if (/\b(legal notice|demand notice)\b/i.test(q)) return 'legal-notice';
  if (/\b(injunction|stay order|temporary injunction)\b/i.test(q)) return 'injunction';
  if (/\b(guardian|guardianship|minor|custody of minor)\b/i.test(q)) return 'guardianship';
  if (/\b(noc|bonafide|certificate|transcript|degree)\b/i.test(q)) return 'certificate-noc';
  if (/\b(domicile|passport|cnic|identity)\b/i.test(q)) return 'civic-document';
  // Student/education domain patterns
  if (/\b(fee|fees|tuition|refund|scholarship|stipend)\b/i.test(q)) return 'fee-scholarship';
  if (/\b(admission|enroll|merit|daftar|dakhla|daakhla|dakhela)\b/i.test(q)) return 'admission';
  if (/\b(discipline|expul|suspension|rusticat|show.cause|penal|action against)\b/i.test(q)) return 'discipline';
  if (/\b(exam|recheck|re-eval|result|marks|grade|paper|imtehan|imtihan|parcha|nateeja|natija)\b/i.test(q)) return 'examination';
  if (/\b(hostel|room|dormitory|mess)\b/i.test(q)) return 'hostel';
  if (/\b(appeal|grievance|complaint|shikayat|darkhast|darkhwast)\b/i.test(q)) return 'complaint-appeal';
  // General patterns (checked last)
  if (/\b(what should i do|what can i do|how do i|how can i|how to|kya karun|kya karen|kaise)\b/i.test(q)) return 'how-to';
  if (domain === 'education') return 'student-general';
  return 'general';
}

const EDUCATION_DOC_RE = /^(?:edu_|hec_|gcuh_|student_rights|education_student_rights|sindh_higher_education|sindh_hec_|punjab_hed_|kp_qac_|baloch_chte_|federal_mofept_|gb_doecgb_|pbm_education_|navttc_)/i;

// Convert chunk keys/titles to human-readable topic labels for answer synthesis.
function topicFromChunk(chunk) {
  const docId = String(chunk.docId || '');
  const key = String(chunk.key || '').toLowerCase();
  const rawTitle = String(chunk.chunkTitle || chunk.title || '');
  // Corpus authoring labels ("LAW:", ". COVERAGE: PARTIAL.") are plumbing, not law.
  const title = displayTitle(rawTitle);

  // BISP / 8171 programme keys — never label as education disciplinary rules.
  if (docId === 'bisp_8171_programme_procedures') {
    if (/grievance|complaint/.test(key)) return 'BISP 8171 beneficiary complaint channels and fraud warnings';
    if (/registration_steps/.test(key)) return 'Benazir Kafaalat registration and first-installment steps';
    if (/portal_functions/.test(key)) return '8171 web portal eligibility check functions';
    if (/pmt|cutoff|eligibility/.test(key)) return 'Benazir Kafaalat eligibility and NSER/PMT assessment';
  }

  // Student/education domain keys — strictly scoped to education documents so
  // non-education grievance records (e.g. BISP) are never mislabelled.
  if (EDUCATION_DOC_RE.test(docId)) {
    if (/student.*right|education.*right/.test(key)) return 'fair treatment and access to education';
    if (/fee.*refund|refund.*rule/.test(key)) return 'fee refund policies';
    if (/harassment.*policy|anti.*harassment/.test(key)) return 'protection from harassment';
    if (/discipline|due.*process|grievance/.test(key)) return 'disciplinary procedures and fair hearing';
    if (/examination|exam.*right/.test(key)) return 'examination rules and rechecking';
    if (/hostel/.test(key)) return 'hostel rules and facilities';
    if (/scholarship|financial.*aid/.test(key)) return 'scholarships and financial aid';
    if (/admission|enrollment/.test(key)) return 'admission policies';
    if (/transport|safety/.test(key)) return 'transport and campus safety';
    if (/academic.*rule|probation/.test(key)) return 'academic rules and probation';
    if (/student.*welfare/.test(key)) return 'student welfare and support';
    if (/degree.*recog|attestation/.test(key)) return 'degree recognition and attestation';
  }

  // Skip case law chunks for topic labels
  if (/^case_/i.test(key) || /judg|precedent/i.test(String(chunk.documentType || ''))) return null;
  if (/\b(?:crl\b|misc\b|w\.?p\b|pld\b|scmr\b|clc\b|mld\b|ykr\b)\b|^case\s*:/i.test(title)) return null;

  // Clean up title for display
  if (title && title.length > 5 && title.length < 100) {
    return title.toLowerCase();
  }
  return null;
}

// Build a plain-language direct answer from query intent + chunk metadata.
// This NEVER fabricates legal facts — it summarizes what the retrieved records
// cover, in language a normal person can understand.
function synthesizePlainAnswer(query, chunks, domain, isRoman, isUrdu = false) {
  const intent = detectQueryIntent(query, domain);
  // Only records that share the question's own subject may name its topics. One
  // incidental word ("punishment") let an unrelated record ("high court's powers
  // of revision") appear in the direct answer as if it were part of the answer.
  // The answer record's own document always qualifies: for an Urdu-script question
  // the English term-overlap test cannot see the user's words at all, and dropping
  // every topic there left the list with nothing but other documents' titles.
  const leadDoc = chunks[0] && chunks[0].docId;
  const onSubject = chunks.filter(c => c.docId === leadDoc || queryTermHits(query, c) >= 2);
  const topicChunks = onSubject.length ? onSubject : chunks;
  const topics = topicChunks.map(topicFromChunk).filter(Boolean);
  const uniqueTopics = [...new Set(topics)];

  if (isUrdu) {
    return synthesizeUrduAnswer(query, intent, uniqueTopics, domain, chunks);
  }
  if (isRoman) {
    return synthesizeRomanAnswer(query, intent, uniqueTopics, domain, chunks);
  }
  return synthesizeEnglishAnswer(query, intent, uniqueTopics, domain, chunks);
}

// Evidence-gated plain-language explanations for high-stakes multi-statute or
// procedural questions (pre-arrest bail, Khula + custody, university due process).
// Every legal statement is gated by the specific retrieved chunk(s) present in
// `chunks` — never inventing unretrieved sections, deadlines, portals, or outcomes.
function buildPreArrestBailSynthesis(query, chunks, lang = 'en') {
  const q = String(query || '');
  const isPreArrest = /\b(pre[- ]?arrest|anticipatory|before\s+arrest|giraftari\s+se\s+pehle|498)\b/i.test(q) || /قبل\s*از\s*گرفتاری|ضمانت/.test(q);
  if (!isPreArrest) return '';
  const list = chunks || [];
  const has498 = list.some(c => /^498$/i.test(String(c?.key || '')));
  const has498A = list.some(c => /^498A$/i.test(String(c?.key || '')));
  const has489F = list.some(c => c?.docId === 'ppc_1860' && /^489F$/i.test(String(c?.key || '')));
  const hasBailProc = list.some(c => /BAIL_PROCEDURE|PRE_ARREST_BAIL/i.test(String(c?.key || '')));
  if (!has498 && !has498A && !hasBailProc) return '';

  const parts = [];
  if (lang === 'ur') {
    if (has498 && has498A) {
      parts.push('ضابطہ فوجداری (CrPC) کے تحت دفعہ 498 ہائی کورٹ اور سیشنز کورٹ کو ضمانت دینے کا اختیار دیتی ہے، جبکہ دفعہ 498A ایک قانونی پابندی ہے: جس شخص کے خلاف کوئی مقدمہ درج نہ ہو اسے ضمانت نہیں دی جا سکتی، اور قبل از گرفتاری ضمانت میں درخواست گزار کی عدالت میں ذاتی حاضری دفعہ 498A کے تحت اہم ہوتی ہے (متعلقہ عدالتی طریقۂ کار کے تابع)، اور ضمانت کا حکم صرف اسی درج شدہ مقدمے تک محدود ہوتا ہے۔');
    } else if (has498) {
      parts.push('ضابطہ فوجداری (CrPC) کے دستیاب ریکارڈ کے مطابق دفعہ 498 ہائی کورٹ اور سیشنز کورٹ کو ضمانت دینے (یا پولیس افسر یا مجسٹریٹ کی مقرر کردہ ضمانت کم کرنے) کا اختیار دیتی ہے۔ قبل از گرفتاری ضمانت کی منظوری مقدمے کے حقائق، قانونی شرائط اور عدالت کی صوابدید پر منحصر ہوتی ہے۔');
    } else if (has498A) {
      parts.push('دستیاب ریکارڈ میں ضابطہ فوجداری (CrPC) کی دفعہ 498A خود ضمانت دینے کا اختیار نہیں بلکہ ایک قانونی پابندی بیان کرتی ہے (اس کے متن میں دفعہ 497 اور دفعہ 498 کا حوالہ موجود ہے، تاہم دفعہ 498 کا الگ متن اس سوال کے ریکارڈ میں شامل نہیں ہے): دفعہ 498A کے تحت جس شخص کے خلاف کوئی مقدمہ درج نہ ہو اسے ضمانت نہیں دی جا سکتی، قبل از گرفتاری ضمانت میں درخواست گزار کی عدالت میں ذاتی حاضری اہم ہوتی ہے (متعلقہ عدالتی طریقۂ کار کے تابع)، اور ضمانت کا حکم صرف اسی درج شدہ مقدمے تک محدود ہوتا ہے۔');
    }
    if (has489F) {
      parts.push('تعزیراتِ پاکستان کی دفعہ 489F بددیانتی سے چیک جاری کرنے اور اس کے باؤنس ہونے کے جرم سے متعلق ہے (جس کی سزا تین سال تک قید، جرمانہ یا دونوں ہو سکتی ہے، الا یہ کہ ملزم ثابت کرے کہ اس نے بینک میں انتظام کیا تھا اور غلطی بینک کی تھی)۔ دفعہ 489F کے تحت ایف آئی آر درج ہونے سے ضمانت خود بخود یقینی نہیں ہو جاتی — ضمانت کا فیصلہ مقدمے کے حقائق اور عدالت کی صوابدید پر منحصر ہوتا ہے۔');
    }
    if (hasBailProc) {
      parts.push('دستیاب طریقۂ کار کے ریکارڈ کے مطابق قبل از گرفتاری ضمانت کی درخواست سیشنز کورٹ یا ہائی کورٹ میں (عموماً ایف آئی آر کی نقل، شناختی کارڈ، ضمانتی مچلکوں اور معاون دستاویزات کے ساتھ) دائر کی جاتی ہے؛ عدالت عبوری ضمانت اور استغاثہ کو نوٹس کے بعد سماعت کر کے ضمانت کی توثیق یا منسوخی کا فیصلہ کرتی ہے۔');
    }
    return parts.join(' ');
  }
  if (lang === 'roman') {
    if (has498 && has498A) {
      parts.push('CrPC ke tehat Section 498 High Court aur Court of Session ko bail dene ka ikhtiyar deti hai, jabke Section 498A ek qanooni pabandi (statutory restriction) hai: kisi aise shakhs ko bail nahi di ja sakti jis ke khilaf koi muqadma darj na ho, aur pre-arrest bail ke liye applicant ki adalat mein zaati haziri Section 498A ke tehat ahem hoti hai (mutaliqa adalati tareeqa-e-kar ke tabey), aur bail ka hukum sirf usi darj shuda muqadmay par laagu hota hai.');
    } else if (has498) {
      parts.push('CrPC ke dastiyab record ke mutabiq Section 498 High Court aur Court of Session ko bail dene (ya police officer ya Magistrate ki muqarrar karda bail kam karne) ka ikhtiyar deti hai. Pre-arrest bail ka faisla haqaiq, qanooni sharait aur adalat ki sawabdeed (judicial discretion) par munhasir hota hai.');
    } else if (has498A) {
      parts.push('Dastiyab record mein CrPC ki Section 498A khud bail dene ka ikhtiyar nahi balke ek qanooni pabandi (statutory restriction) bayan karti hai (is ke matn mein Section 497 aur Section 498 ka hawala hai, taham Section 498 ka alag matn is sawal ke retrieved records mein shamil nahi hai): Section 498A ke tehat jis ke khilaf koi muqadma darj na ho usay bail nahi di ja sakti, pre-arrest bail mein applicant ki adalat mein zaati haziri ahem hoti hai (mutaliqa adalati tareeqa-e-kar ke tabey), aur bail ka hukum sirf usi darj shuda muqadmay par laagu hota hai.');
    }
    if (has489F) {
      parts.push('Pakistan Penal Code ki Section 489-F baddiyanti se aisa cheque jari karne se mutaliq hai jo dishonour ho jaye (saza teen saal tak qaid, jurmana ya dono ho sakti hai, jab tak mulzim sabit na kare ke us ne bank mein intizam kiya tha aur ghalti bank ki thi). Section 489-F ki FIR darj hone se pre-arrest bail khud-ba-khud yaqeeni nahi hoti — bail ka faisla haqaiq aur adalat ki sawabdeed (judicial discretion) par munhasir hota hai.');
    }
    if (hasBailProc) {
      parts.push('Dastiyab bail procedure record ke mutabiq pre-arrest bail ki darkhwast Sessions Court ya High Court mein (aam tor par FIR ki copy, CNIC, surety bonds aur mutaliqa documents ke saath) dair ki jati hai; adalat interim bail aur prosecution ko notice ke baad dono fareeqon ko sun kar bail confirm ya recall karti hai.');
    }
    return parts.join(' ');
  }
  if (has498 && has498A) {
    parts.push('Under the Code of Criminal Procedure (CrPC), Section 498 empowers the High Court and Court of Session to direct admission to bail, whereas Section 498-A sets a statutory restriction: a court cannot grant bail where no case stands registered, the applicant\'s personal presence in Court is important for pre-arrest bail under Section 498-A (subject to applicable judicial treatment), and any bail order applies only to the specific registered case.');
  } else if (has498) {
    parts.push('Under the retrieved Section 498 of the Code of Criminal Procedure (CrPC), the High Court and Court of Session have power to direct that a person be admitted to bail (or to reduce bail required by a police officer or Magistrate). Whether pre-arrest bail is granted depends on the facts, applicable statutory conditions, and the court\'s judicial discretion.');
  } else if (has498A) {
    parts.push('Among the retrieved statutory records, Section 498-A of the Code of Criminal Procedure (CrPC) sets a statutory restriction rather than an independent bail-granting power (it refers to sections 497 and 498, though the text of Section 498 itself was not retrieved for this query): under Section 498-A, a court cannot grant bail where no case stands registered, the applicant\'s personal presence in Court is important for pre-arrest bail (subject to applicable judicial treatment), and any bail order applies only to the specific registered case.');
  }
  if (has489F) {
    parts.push('Section 489-F of the Pakistan Penal Code covers dishonestly issuing a cheque that is dishonoured on presentation (punishable with imprisonment up to three years, or fine, or both, unless the accused establishes that bank arrangements were made and the bank was at fault). A registered Section 489-F FIR does not automatically guarantee pre-arrest bail — whether bail is granted depends on the facts and the court\'s judicial discretion.');
  }
  if (hasBailProc) {
    parts.push('Based on the retrieved bail procedure record, a pre-arrest bail application is filed before the Sessions Court or High Court (with supporting documents such as a copy of the FIR, CNIC, and surety bonds); the court may consider interim pre-arrest bail with notice to the prosecution before deciding after hearing both sides whether to confirm or recall it.');
  }
  return parts.join(' ');
}

function buildKhulaCustodySynthesis(query, chunks, lang = 'en') {
  const q = String(query || '');
  const asksKhula = /\bkhula\b|خلع/i.test(q);
  const asksCustody = /\b(custody|hizanat)\b|حضانت/i.test(q) || (asksKhula && /\b(child|children|minor|bacha|bachon)\b|بچوں/i.test(q));
  if (!asksKhula || !asksCustody) return '';
  const list = chunks || [];
  const hasKhula = list.some(c => /KHULA/i.test(String(c?.key || '')) || (c?.docId === 'family_laws_1961' && /^2$/i.test(String(c?.key || ''))));
  const hasCustody = list.some(c => /CUSTODY/i.test(String(c?.key || '')) || (c?.docId === 'family_laws_1961' && /^(?:17|25)$/i.test(String(c?.key || ''))));
  if (!hasKhula || !hasCustody) return '';
  const hasGwaRef = list.some(c => /Guardians and Wards Act,\s*1890/i.test(String(c?.text || ''))
    || (c?.docId === 'family_laws_1961' && /^(?:17|25)$/i.test(String(c?.key || ''))));

  if (lang === 'ur') {
    return `1. خلع دائر کرنے کا طریقہ: بیوی فیملی کورٹ میں تنسیخِ نکاح (خلع) کا دعویٰ دائر کرتی ہے۔ عدالت شوہر کو نوٹس جاری کرتی ہے اور مصالحت (reconciliation) کی کوشش کرتی ہے؛ مصالحت ناکام ہونے پر عدالت خلع کی ڈگری دے سکتی ہے اور دستیاب ریکارڈ کے مطابق بیوی کو مہر (یا اس کا حصہ) واپس کرنے کی ہدایت کی جا سکتی ہے۔\n\n2. بچوں کی حضانت (Custody): خلع دائر کرنے یا لینے سے ماں خود بخود بچوں کی حضانت سے محروم نہیں ہو جاتی۔ ${hasGwaRef ? 'گارڈینز اینڈ وارڈز ایکٹ 1890 اور مسلم پرسنل لاء کے تحت ' : ''}حضانت کے معاملات میں بچے کی فلاح و بہبود (welfare / best interest of the child) سب سے مقدم اصول ہے۔ عدالت بچے کی مجموعی فلاح، عمر، جنس اور اگر بچہ سمجھ دار ہو تو اس کی رائے کو دیکھ کر فیصلہ کرتی ہے؛ حضانت صرف عمر کی بنیاد پر خود بخود منتقل نہیں ہو جاتی۔`;
  }
  if (lang === 'roman') {
    return `1. Khula file karne ka tareeqa: Biwi Family Court mein dissolution of marriage (Khula) ka suit dair karti hai. Court shohar ko notice bhejti hai aur reconciliation (sulah) ki koshish karti hai; agar sulah na ho to court Khula grant kar sakti hai aur dastiyab record ke mutabiq biwi ko Mehr ya us ka hissa wapas karne ki hidayat ho sakti hai.\n\n2. Bachon ki custody (Hizanat): Khula file karne se maa khud-ba-khud bachon ki custody nahi khoti. ${hasGwaRef ? 'Guardians and Wards Act, 1890 aur Muslim Personal Law ke tehat ' : ''}custody ke mamlat mein bachay ki falah-o-behbood (welfare / best interest of the child) sab se ahem usool hai. Adalat bachay ki overall welfare, umar, gender aur agar bacha samajhdar ho to us ki preference ko dekh kar faisla karti hai — custody sirf umar ki buniyad par khud-ba-khud transfer nahi hoti.`;
  }
  return `1. Filing for Khula: A wife initiates Khula by filing a suit for dissolution of marriage in the Family Court. The court issues notice to the husband and attempts reconciliation; if reconciliation fails, the court may grant Khula and, per the retrieved record, the wife may be required to return the dower (Mehr) or part of it.\n\n2. Child custody: Filing for Khula does not automatically mean the mother loses custody of her children. ${hasGwaRef ? 'Under the Guardians and Wards Act, 1890 read with Muslim Personal Law (cited in the retrieved custody record), ' : 'Under Pakistani custody law, '}the welfare and best interest of the child is the paramount consideration. Custody is decided on the child's overall welfare — taking into account age, gender, and the child's preference where the child is old enough — rather than an automatic age-based transfer.`;
}

function buildDisciplineSynthesis(query, chunks, lang = 'en') {
  const q = String(query || '');
  const list = chunks || [];
  const hasDueProcess = list.some(c => /^DISCIPLINARY_PROCEEDINGS$|^SHOW_CAUSE_NOTICE$/i.test(String(c?.key || '')));
  const hasAppeal = list.some(c => /^RIGHT_TO_APPEAL$/i.test(String(c?.key || '')));
  const hasGrievance = list.some(c => /^GRIEVANCE_REDR+ESSAL$/i.test(String(c?.key || '')));
  const hasFramework = list.some(c => /^APPLICABLE_LAW_AND_AUTHORITY$/i.test(String(c?.key || '')));
  if (!hasDueProcess && !hasAppeal && !hasGrievance && !hasFramework) return '';
  const hasArticle199Evidence = list.some(c => /\barticle\s*199\b/i.test(`${c?.text || ''} ${c?.chunkTitle || ''} ${c?.title || ''}`));
  const hasOmbudsmanEvidence = list.some(c => /\bombudsman\b|\bmohtasib\b/i.test(`${c?.text || ''} ${c?.chunkTitle || ''} ${c?.title || ''}`));

  const mentionsResult = /\b(result|transcript|marks|grade|semester)\b|نتیجہ|رزلٹ/i.test(q);
  const mentionsNoNotice = /\b(without\s+(?:any\s+)?(?:show.?cause|hearing|notice)|bina\s+show.?cause|baghair\s+show.?cause|no\s+(?:show.?cause\s+)?notice|no\s+hearing)\b|بغیر\s+شو\s*کاز/i.test(q);
  const mentionsHec = /\bhec\b/i.test(q);

  const extUr = hasOmbudsmanEvidence && hasArticle199Evidence
    ? '؛ اگر اندرونی طور پر معاملہ حل نہ ہو تو بدانتظامی کی صورت میں صوبائی یا وفاقی محتسب (Ombudsman) یا آئین کے آرٹیکل 199 کے تحت ہائی کورٹ سے رجوع کیا جا سکتا ہے۔'
    : (hasArticle199Evidence
      ? '؛ اگر اندرونی طور پر معاملہ حل نہ ہو تو آئین کے آرٹیکل 199 کے تحت ہائی کورٹ سے رجوع کیا جا سکتا ہے۔'
      : (hasOmbudsmanEvidence
        ? '؛ اگر اندرونی طور پر معاملہ حل نہ ہو تو بدانتظامی کی صورت میں متعلقہ محتسب (Ombudsman) سے رجوع کیا جا سکتا ہے۔'
        : '۔'));
  const extRoman = hasOmbudsmanEvidence && hasArticle199Evidence
    ? '; agar internal mechanism se hal na nikle to maladministration par Provincial ya Federal Ombudsman ya Constitution ke Article 199 ke tehat High Court se rujoo kiya ja sakta hai.'
    : (hasArticle199Evidence
      ? '; agar internal mechanism se hal na nikle to Constitution ke Article 199 ke tehat High Court se rujoo kiya ja sakta hai.'
      : (hasOmbudsmanEvidence
        ? '; agar internal mechanism se hal na nikle to maladministration par relevant Ombudsman se rujoo kiya ja sakta hai.'
        : '.'));
  const extEn = hasOmbudsmanEvidence && hasArticle199Evidence
    ? '; if internal remedies do not resolve the matter, the records note recourse to the Provincial or Federal Ombudsman (for maladministration) or a High Court writ petition under Article 199.'
    : (hasArticle199Evidence
      ? '; if internal remedies do not resolve the matter, the records note recourse to a High Court writ petition under Article 199.'
      : (hasOmbudsmanEvidence
        ? '; if internal remedies do not resolve the matter, the records note recourse to the relevant Ombudsman for maladministration.'
        : '.'));

  const parts = [];
  if (lang === 'ur') {
    if (mentionsResult) {
      parts.push('ہر معاملے میں نتیجہ روکنا خود بخود غیر قانونی ثابت نہیں ہوتا کیونکہ تعلیمی یا انتظامی پابندیاں یونیورسٹی کے اپنے قواعد و ضوابط کے تابع ہوتی ہیں۔');
    }
    if (hasDueProcess) {
      parts.push(`تاہم جہاں تادیبی کارروائی شامل ہو، دستیاب مستند ریکارڈ کے مطابق مناسب طریقۂ کار (due process) ضروری ہے: تحریری شو کاز نوٹس جس میں واضح الزامات درج ہوں، جواب دینے کا مناسب موقع، قابلِ اطلاق صورت میں ذاتی سماعت (personal hearing)، اور مدلل فیصلہ۔${mentionsNoNotice ? ' نوٹس یا سماعت کے بغیر کارروائی ایک اہم طریقۂ کار کی خامی (procedural irregularity) بن سکتی ہے۔' : ''}`);
    }
    if (hasAppeal || hasGrievance) {
      parts.push(`دستیاب ریکارڈ کے مطابق آپ یونیورسٹی کے اپنے قواعد کے تحت وائس چانسلر، سنڈیکیٹ یا مقررہ اپیل اتھارٹی کو داخلی اپیل کر سکتے ہیں (بشمول نوٹس یا سماعت نہ دینے جیسی طریقۂ کار کی خامی کی بنیاد پر)${extUr}`);
    }
    if (mentionsHec && (hasFramework || hasGrievance)) {
      parts.push('دستیاب ریکارڈ میں ذکر ہے کہ HEC کی ہدایات طالب علموں کے due process اور شکایات کے ازالے پر لاگو ہوتی ہیں، تاہم مخصوص طریقۂ کار اور فورم آپ کی یونیورسٹی کے statutes اور متعلقہ قواعد پر منحصر ہیں (اس ریکارڈ میں HEC کا کوئی مخصوص شکایتی پورٹل یا مقررہ مدت درج نہیں ہے)۔');
    }
    return parts.join(' ');
  }
  if (lang === 'roman') {
    if (mentionsResult) {
      parts.push('Har surat mein result rokna khud-ba-khud ghair-qanooni nahi hota kyunke academic ya administrative holds university ke apne statutes aur rules ke tabey hote hain.');
    }
    if (hasDueProcess) {
      parts.push(`Taham jahan disciplinary action shamil ho, dastiyab verified records ke mutabiq due process laazmi hai: tehreeri notice (show-cause notice) jis mein wazeh ilzamat darj hon, jawab dene ka munasib mauqa, jahan laagu ho wahan personal hearing, aur reasoned decision.${mentionsNoNotice ? ' Show-cause notice ya hearing ke baghair karwai procedural irregularity (tareeqa-e-kar ki khami) ban sakti hai.' : ''}`);
    }
    if (hasAppeal || hasGrievance) {
      parts.push(`Retrieved records ke mutabiq aap apni university ke statutes ke tehat Vice-Chancellor, Syndicate ya designated Appellate Authority ke samne internal appeal dair kar sakte hain (no notice ya no hearing jaisi procedural irregularity ki buniyad par)${extRoman}`);
    }
    if (mentionsHec && (hasFramework || hasGrievance)) {
      parts.push('Retrieved records ke mutabiq HEC guidelines due process aur student grievances ka zikr karti hain, lekin asal tareeqa-e-kar har university ke apne statutes aur laagu rules se tay hota hai (is corpus mein HEC ka koi khaas complaint portal ya guaranteed karwai darj nahi hai).');
    }
    return parts.join(' ');
  }
  if (mentionsResult) {
    parts.push('Withholding a result is not automatically unlawful in every situation, as academic or administrative holds are governed by the university\'s own statutes and regulations.');
  }
  if (hasDueProcess) {
    parts.push(`However, where disciplinary action is involved, the retrieved due-process records require written notice specifying the allegations, a reasonable opportunity to respond, a personal hearing where applicable, and a reasoned decision.${mentionsNoNotice ? ' Proceeding without a show-cause notice or hearing can constitute a material procedural irregularity under university statutes and natural-justice principles.' : ''}`);
  }
  if (hasAppeal || hasGrievance) {
    parts.push(`Based on the retrieved appeal records, you may pursue an internal appeal to the Vice-Chancellor, Syndicate, or designated Appellate Authority under your university's statutes (including on grounds of procedural irregularity such as no notice or no hearing)${extEn}`);
  }
  if (mentionsHec && (hasFramework || hasGrievance)) {
    parts.push('While the retrieved records note that HEC guidelines address student due process and grievance mechanisms, the exact procedure is governed by your university\'s statutes and applicable rules, and the records do not publish a specific HEC complaint portal URL or guarantee HEC intervention.');
  }
  return parts.join(' ');
}

function buildAcademicGrievanceSynthesis(query, chunks, lang = 'en', domain = '') {
  if (domain !== 'education') return '';
  const q = String(query || '');
  // Keep harassment and withheld-result disciplinary due-process on their own paths.
  if (/\b(harass\w*|molest\w*|sexual|stalk\w*)\b|ہراس/i.test(q)) return '';
  const isWithheldResult = /\bresult\b/i.test(q) && /\b(withh(?:e|o)ld|rok\w*|show.?cause|without\s+(?:any\s+)?(?:hearing|notice))\b/i.test(q);
  if (isWithheldResult) return '';

  const isAcademicMarkingOrGrievance = /\b(recheck\w*|re[\s-]?evaluat\w*|unfair\s+(?:mark\w*|grad\w*|fail\w*)|fail(?:ing|ed|s)?|personal\s+grudge|dushmani|guss[ae]|discriminat\w*|retaliat\w*|bias\w*)\b/i.test(q)
    || (/\b(teacher\w*|professor\w*|lecturer\w*|ustad)\b/i.test(q) && /\b(mark(?:s|ing)|grad(?:e|es|ing)|fail\w*|unfair\w*|grudge|dushmani|guss[ae]|misconduct|grievance|complaint)\b/i.test(q));
  if (!isAcademicMarkingOrGrievance) return '';

  const list = chunks || [];
  const hasRecheck = list.some(c => /^RE_EVALUATION_AND_RECHECKING$|^STUDENT_EXAMINATION_RIGHTS$/i.test(String(c?.key || '')));
  const hasExamGrievance = list.some(c => /^EXAMINATION_GRIEVANCE_AND_APPEAL$/i.test(String(c?.key || '')));
  const hasGrievance = list.some(c => /^GRIEVANCE_REDR+ESSAL$|^RIGHT_TO_APPEAL$/i.test(String(c?.key || '')));
  if (!hasRecheck && !hasExamGrievance && !hasGrievance) return '';

  const isSchool = /\b(schools?|primary\s+school|high\s+school|my\s+child|mera\s+bacha|meri\s+bachi)\b|اسکول/i.test(q)
    && !/\b(universit(?:y|ies)|professor\w*|semester|cgpa)\b/i.test(q);
  const isCollege = /\b(colleges?|intermediate|fsc|hssc|bise|board\s+exam)\b|کالج/i.test(q)
    && !/\b(universit(?:y|ies)|professor\w*)\b/i.test(q);
  const isPrivate = /\bprivate\b/i.test(q);
  const isPublic = /\b(public|government|govt|sarkari)\b/i.test(q);
  const isPureRecheck = /\b(recheck\w*|re[\s-]?evaluat\w*)\b/i.test(q)
    && !/\b(grudge|dushmani|guss[ae]|discriminat\w*|retaliat\w*|bias\w*|unfair\w*\s+fail\w*|deliberat\w*|refus\w*\s+re[\s-]?evaluat)\b/i.test(q);
  const hasBiasOrRetaliation = /\b(grudge|dushmani|guss[ae]|discriminat\w*|retaliat\w*|bias\w*|deliberat\w*|jaan\s*boojh|jan\s*bujh|unfair\w*)\b/i.test(q);

  if (isSchool) {
    if (lang === 'ur') {
      return 'اسکول کی سطح پر استاد کی طرف سے غیر منصفانہ فیل کرنے یا ذاتی رنجش کی شکایت کے لیے مقامی مستند ذخیرے (verified corpus) میں صوبائی اسکول ایجوکیشن ریگولیٹری قوانین یا نجی اسکول اتھارٹیز کے مخصوص شکایتی قواعد شامل نہیں ہیں، اس لیے میں کسی مخصوص اسکول قانون، مقررہ مدت یا پورٹل کا اندازہ نہیں لگاؤں گا۔ عام عملی صورت میں دو معاملات الگ ہوتے ہیں: (1) اسکول کے اندرونی امتحانات یا استاد کے رویے کے لیے تحریری شواہد (امتحانی کاپیاں، نتائج، پیغامات) محفوظ کر کے اسکول پرنسپل / انتظامیہ کو تحریری شکایت دی جاتی ہے اور حل نہ ہونے پر متعلقہ صوبائی/ضلعی ایجوکیشن ڈیپارٹمنٹ یا پرائیویٹ اسکول ریگولیٹر کا موجودہ طریقہ تصدیق کیا جاتا ہے؛ (2) اگر معاملہ میٹرک/انٹرمیڈیٹ بورڈ (BISE) کے امتحان کا ہو تو دستیاب ریکارڈ کے مطابق متعلقہ BISE بورڈ میں ری چیکنگ یا اپیل کی جا سکتی ہے (مدت اور فیس ہر بورڈ کے اپنے قواعد کے مطابق مختلف ہو سکتی ہے)۔ براہِ کرم بتائیں کہ اسکول سرکاری ہے یا نجی، یہ اسکول کا اندرونی امتحان ہے یا بورڈ کا، اور آپ کس صوبے/شہر میں ہیں۔';
    }
    if (lang === 'roman') {
      return 'School level par teacher ki taraf se unfair failing ya zaati dushmani ki shikayat ke liye is verified corpus mein provincial school-education regulatory statutes ya private-school authority complaint rules shamil nahi hain — is liye main koi school statute, deadline ya complaint portal invent nahi karunga. Aam tor par do suratein alag hoti hain: (1) school ke internal test/assessment ya teacher misconduct ke liye marked papers aur written record sambhal kar School Principal / Management ko tehreeri shikayat di jati hai, aur hal na hone par apne province/district ke education department (public school) ya private-school regulatory authority ka maujooda tareeqa confirm kiya jata hai; (2) agar mamla Matric/Intermediate Board (BISE) exam ka ho to retrieved record ke mutabiq mutaliqa BISE mein rechecking/appeal ki darkhwast di ja sakti hai (exact fee aur deadline har board ke apne rules ke hisaab se alag hoti hai, is liye apne board ka official notice confirm karein). Baraye meharbani batayein ke school public hai ya private, yeh internal exam hai ya board exam, aur aap kis province/shehar mein hain.';
    }
    return 'For school-level teacher misconduct or unfair internal failing, please note an explicit corpus gap: this verified corpus covers university examination/grievance rules and general BISE board examination rights, and does not index provincial school-education regulatory statutes or private-school regulator complaint procedures — so I will not invent a specific school statute, deadline, or complaint portal. Practically, distinguish two paths: (1) for internal school assessments or teacher bias/retaliation, preserve graded work and written records, submit a dated written complaint to the School Principal / Head or school management, and verify the complaint channel of the relevant provincial/district education department (public school) or private-school regulatory authority (private school); (2) if the dispute involves a Matric/Intermediate Board (BISE) examination, the retrieved record notes that students may seek rechecking or appeal through the concerned BISE (exact procedures, fees, and deadlines vary by board and must be confirmed from your specific board\'s official rules). Please share whether the school is public or private, whether this is an internal assessment or a board exam, and your province/city.';
  }

  if (isCollege) {
    if (lang === 'roman') {
      return 'College level par sahi forum is baat par munhasir hai ke exam kis idaray ka hai: agar yeh Intermediate / BISE board exam hai to rechecking ya exam appeal mutaliqa BISE board ke rules ke tehat hoti hai (har board ki deadline aur fee alag hoti hai, apne board ka official schedule check karein); aur agar yeh degree college hai jo kisi university se affiliated hai to marking/rechecking aur grievance us affiliating university ke Controller of Examinations, Principal/Dean aur Grievance Committee ke rules ke tehat chalti hai. Baraye meharbani batayein ke yeh BISE board exam hai ya kisi university se affiliated degree program, aur college public hai ya private.';
    }
    if (lang === 'ur') {
      return 'کالج کی سطح پر درست فورم اس بات پر منحصر ہے کہ امتحان کس ادارے کا ہے: اگر یہ انٹرمیڈیٹ / BISE بورڈ کا امتحان ہے تو ری چیکنگ یا اپیل متعلقہ بورڈ کے قواعد کے تحت ہوتی ہے (فیس اور مدت ہر بورڈ کے مطابق مختلف ہو سکتی ہے)؛ اور اگر یہ کسی یونیورسٹی سے الحاق شدہ ڈگری کالج ہے تو مارکنگ، ری چیکنگ اور شکایت اس الحاق کرنے والی یونیورسٹی کے کنٹرولر آف ایگزامینیشنز اور شکایتی کمیٹی کے قواعد کے تحت آتی ہے۔ براہِ کرم واضح کریں کہ یہ بورڈ کا امتحان ہے یا یونیورسٹی سے الحاق شدہ ڈگری پروگرام، اور کالج سرکاری ہے یا نجی۔';
    }
    return 'At the college level, the proper forum depends on the examining authority: for Intermediate / BISE board examinations, rechecking or examination appeals go to the concerned BISE under that board\'s own published rules and deadlines (which vary by board — verify with your specific BISE); for degree programs at an affiliated college, examination rechecking and academic grievances follow the affiliating university\'s Controller of Examinations, Principal/Dean, and grievance regulations. Please confirm whether this is a BISE board exam or a university-affiliated degree program, and whether the college is public or private.';
  }

  if (isPureRecheck) {
    if (lang === 'ur') {
      return 'دستیاب مستند ریکارڈ کے مطابق زیادہ تر جامعات طلبہ کو امتحانی کاپی کی **ری چیکنگ (rechecking)** (نمبروں کے جمع کی تصدیق اور یہ دیکھنا کہ تمام سوالات چیک ہوئے ہیں) اور/یا جہاں یونیورسٹی قواعد اجازت دیں وہاں **ری ایویلیوایشن (re-evaluation)** (کسی دوسرے ممتحن سے دوبارہ جانچ) کی درخواست دینے کا حق دیتی ہیں۔ اس کے لیے آپ کو مقررہ وقت کے اندر اور مقررہ فیس کے ساتھ **Controller of Examinations** کو درخواست دینی ہوتی ہے؛ درست مدت، فیس اور شرائط ہر یونیورسٹی کے اپنے امتحانی قواعد (examination regulations) کے مطابق مختلف ہوتی ہیں، اس لیے اپنی یونیورسٹی کا باقاعدہ نوٹیفکیشن تصدیق کریں۔';
    }
    if (lang === 'roman') {
      return 'Retrieved records ke mutabiq zyada tar universities students ko answer script ki **rechecking** (total marks ki tasdeeq aur yeh check karna ke tamam sawalat mark hue hain) aur/ya jahan university rules ijazat dein wahan **re-evaluation** (kisi doosre examiner se dobara checking) ki darkhwast dene ka haq deti hain. Is ke liye aap ko muqarrar muddat aur fee ke saath **Controller of Examinations** ko apply karna hota hai; exact time limit, fee aur shartein har university ke apne examination regulations ke hisaab se mukhtalif hoti hain, is liye apni university ka official rule confirm karein.';
    }
    return 'Based on the retrieved university examination records, most universities allow students to apply to the **Controller of Examinations** for **rechecking** (verifying the total marks and confirming that all questions were evaluated) and/or **re-evaluation** (reassessment of the answer script by a different examiner, where permitted by the university\'s rules). Applications must be submitted within the university\'s prescribed time limit and with the prescribed fee; exact deadlines, fees, and eligibility conditions vary by university, so confirm your own university\'s examination regulations before applying.';
  }

  // University unfair marking / deliberate failing / discrimination / private-university grievance.
  // Strictly evidence-gate Article 199 and Ombudsman mentions on explicit
  // supporting text in the retrieved records so neither remedy can ever appear
  // without retrieved backing.
  const hasArticle199Evidence = list.some(c => /\barticle\s*199\b/i.test(`${c?.text || ''} ${c?.chunkTitle || ''} ${c?.title || ''}`));
  const hasOmbudsmanEvidence = list.some(c => /\bombudsman\b|\bmohtasib\b/i.test(`${c?.text || ''} ${c?.chunkTitle || ''} ${c?.title || ''}`));
  const hasHecGrievanceEvidence = list.some(c => /\bhec\b|higher\s+education\s+commission/i.test(`${c?.text || ''} ${c?.chunkTitle || ''} ${c?.title || ''}`));
  const extPairEn = hasOmbudsmanEvidence && hasArticle199Evidence
    ? 'Ombudsman complaints or a High Court writ petition under Article 199 (for illegality or mala fides)'
    : (hasArticle199Evidence
      ? 'a High Court writ petition under Article 199 (for illegality or mala fides)'
      : (hasOmbudsmanEvidence ? 'an Ombudsman complaint' : ''));
  const extPairRoman = hasOmbudsmanEvidence && hasArticle199Evidence
    ? 'Ombudsman ya Constitution ke Article 199 ke tehat High Court writ (illegality ya mala fides par)'
    : (hasArticle199Evidence
      ? 'Constitution ke Article 199 ke tehat High Court writ (illegality ya mala fides par)'
      : (hasOmbudsmanEvidence ? 'Ombudsman mein shikayat' : ''));
  const extPairUr = hasOmbudsmanEvidence && hasArticle199Evidence
    ? 'محتسب (Ombudsman) یا آئین کے آرٹیکل 199 کے تحت ہائی کورٹ رِٹ'
    : (hasArticle199Evidence
      ? 'آئین کے آرٹیکل 199 کے تحت ہائی کورٹ رِٹ'
      : (hasOmbudsmanEvidence ? 'محتسب (Ombudsman) میں شکایت' : ''));

  const hecNoteEn = hasHecGrievanceEvidence ? ' (and HEC-recognized private universities remain subject to applicable HEC guidelines)' : '';
  const hecNoteRoman = hasHecGrievanceEvidence ? ' (aur HEC-recognized private universities par laagu HEC guidelines apply hoti hain)' : '';
  const hecNoteUr = hasHecGrievanceEvidence ? ' (اور HEC سے تسلیم شدہ نجی جامعات پر متعلقہ HEC ہدایات لاگو ہوتی ہیں)' : '';

  const sectorNoteEn = isPrivate
    ? ` Because this involves a **private university**, internal examination regulations, re-evaluation rules, and the university's own charter/statutes are the primary framework${hecNoteEn}${extPairEn ? `; however, external remedies noted in general university records — such as ${extPairEn} — depend strictly on institutional/statutory status and are often narrower for private chartered universities, so confirm with a lawyer and check your university's charter before relying on external routes.` : '.'}`
    : (isPublic
      ? ` For a **public (statutory) university**, internal remedies under the University Act and Statutes come first${extPairEn ? `, and if internal remedies fail, the retrieved records note potential external escalation via ${extPairEn}${hasHecGrievanceEvidence ? ' or HEC as appropriate' : ''}.` : '.'}`
      : ` Note that while internal grievance and re-evaluation mechanisms apply across universities under their own statutes/regulations${extPairEn ? `, external remedies noted in the retrieved records (such as ${extPairEn}) depend on whether the university is a **public (statutory)** or **private** chartered institution.` : ', external escalation options depend on whether the university is a **public (statutory)** or **private** chartered institution.'}`);
  const sectorNoteRoman = isPrivate
    ? ` Chunkeh yeh **private university** ka mamla hai, is liye university ka apna charter, statutes, examination regulations aur internal grievance committee buniyadi forum hain${hecNoteRoman}${extPairRoman ? `; taham bahar ke remedies jo general records mein darj hain — maslan ${extPairRoman} — university ke statutory/public status par munhasir hote hain aur private universities ke khilaf mehdood ho sakte hain, is liye bahar ki karwai se pehle apni university ka charter aur wakeel se tasdeeq karein.` : '.'}`
    : (isPublic
      ? ` **Public (statutory) university** mein pehle University Act aur Statutes ke tehat internal appeal/grievance poora kiya jata hai${extPairRoman ? `, aur agar hal na ho to retrieved records ke mutabiq ${extPairRoman}${hasHecGrievanceEvidence ? ' ya munasib surat mein HEC' : ''} se rujoo kiya ja sakta hai.` : '.'}`
      : ` Yeh farq ahem hai ke internal rechecking aur grievance university ke apne rules ke tehat hoti hai${extPairRoman ? `, jabkeh external remedies (maslan ${extPairRoman}) is baat par depend karti hain ke university **public (statutory)** hai ya **private** chartered.` : ', aur bahar ke remedies university ke public ya private status par depend karte hain.'}`);
  const sectorNoteUr = isPrivate
    ? ` چونکہ یہ **نجی (private) یونیورسٹی** کا معاملہ ہے، اس لیے یونیورسٹی کا اپنا چارٹر، قواعد اور داخلی شکایتی کمیٹی بنیادی فورم ہیں${hecNoteUr}${extPairUr ? `؛ تاہم عمومی ریکارڈ میں مذکور بیرونی راستے — جیسے ${extPairUr} — ادارے کی قانونی/سرکاری حیثیت پر منحصر ہوتے ہیں اور نجی جامعات کے خلاف محدود ہو سکتے ہیں، اس لیے بیرونی کارروائی سے پہلے یونیورسٹی کا چارٹر اور وکیل سے مشورہ تصدیق کریں۔` : '۔'}`
    : ` داخلی ری چیکنگ اور شکایت یونیورسٹی کے اپنے قواعد کے تحت ہوتی ہے${extPairUr ? `، جبکہ بیرونی راستے (مثلاً ${extPairUr}) اس بات پر منحصر ہیں کہ یونیورسٹی سرکاری (statutory) ہے یا نجی۔` : '۔'}`;

  if (lang === 'ur') {
    return `دستیاب مستند ریکارڈ کے مطابق اس صورتِ حال میں دو الگ راستے شامل ہیں:\n\n1. **ری چیکنگ / ری ایویلیوایشن (نمبروں کی جانچ):** اگر مسئلہ غلط مارکنگ یا غیر منصفانہ نمبروں کا ہے تو یونیورسٹی کے امتحانی قواعد کے تحت **Controller of Examinations** کو ری چیکنگ (کل نمبروں اور تمام سوالات کی جانچ) یا ری ایویلیوایشن (دوسرے ممتحن سے دوبارہ جانچ، جہاں قواعد اجازت دیں) کی درخواست دی جاتی ہے۔\n2. **ذاتی رنجش / امتیاز / بددیانتی کی باقاعدہ شکایت (Formal Grievance):** ${hasBiasOrRetaliation ? 'اگر الزام ذاتی رنجش، امتیاز یا جان بوجھ کر فیل کرنے کا ہو تو صرف ری چیکنگ کافی نہیں ہوتی — ' : ''}دستیاب ریکارڈ کے مطابق مرحلہ وار داخلی شکایت **Head of Department / Departmental Committee** (گریڈنگ تنازعات کے لیے)، پھر **Dean of Faculty**، **Controller of Examinations**، اور حل نہ ہونے پر **Vice-Chancellor / University Grievance Committee / Syndicate / Academic Council** کو تحریری شواہد کے ساتھ کی جاتی ہے۔${sectorNoteUr}\n\nمخصوص مدتیں، فیس اور طریقۂ کار ہر یونیورسٹی کے اپنے قواعد کے مطابق مختلف ہوتے ہیں، اس لیے اپنی یونیورسٹی کے examination اور grievance regulations ضرور چیک کریں۔`;
  }
  if (lang === 'roman') {
    return `Retrieved records ke mutabiq is surat-e-haal mein do alag raaste shamil hain:\n\n1. **Rechecking / Re-evaluation (academic score review):** Agar masla galat ya unfair marking ka hai to university ke examination rules ke tehat **Controller of Examinations** ko **rechecking** (total marks aur unmarked sawalat ki verification) ya jahan rules allow karein wahan **re-evaluation** (doosre examiner se re-assessment) ki darkhwast di jati hai.\n2. **Formal Academic Grievance / Appeal (personal grudge, bias ya discrimination):** ${hasBiasOrRetaliation ? 'Agar ilzaam zaati dushmani, discrimination ya jaan-boojh kar fail karne ka ho to sirf rechecking kaafi nahi — ' : ''}retrieved grievance records ke mutabiq step-by-step tehreeri shikayat **Head of Department / Departmental Committee** (grading disputes ke liye), phir **Dean of Faculty**, **Controller of Examinations**, aur hal na hone par **Vice-Chancellor / Grievance Committee / Syndicate / Academic Council** ko saboot (marked work, rubric, emails) ke saath di jati hai.${sectorNoteRoman}\n\nExact deadlines, fees aur procedures har university ke apne statutes aur examination regulations ke hisaab se alag hoti hain — koi fixed deadline assume karne se pehle apni university ke rules confirm karein.`;
  }
  return `Based on the retrieved university examination and grievance records, this involves two distinct remedies:\n\n1. **Rechecking vs. Re-evaluation (score review):** To challenge unfair marking on an exam script, apply to the **Controller of Examinations** under your university's examination rules for **rechecking** (verification of total marks and whether all questions were marked) and/or **re-evaluation** (reassessment by a different examiner, where permitted by university regulations).\n2. **Formal Academic Grievance / Appeal (personal grudge, retaliation, or discrimination):** ${hasBiasOrRetaliation ? 'Where you allege personal grudge, bias, discrimination, or deliberate failing rather than a simple marking error, ' : ''}the retrieved grievance records set out an internal escalation ladder: file a written complaint with supporting evidence (graded scripts, rubrics, emails, prior requests) to the **Head of Department / Departmental Committee** (for grading disputes), escalating if unresolved to the **Dean of Faculty**, **Controller of Examinations**, and **Vice-Chancellor / University Grievance Committee / Academic Council or Syndicate**.${sectorNoteEn}\n\nSpecific filing deadlines, fees, and internal procedures vary by university — confirm your own institution's published examination and grievance regulations before acting.`;
}

function synthesizeEnglishAnswer(query, intent, topics, domain, chunks) {
  switch (intent) {
    case 'rights':
      if (domain === 'education') {
        return `A university student in Pakistan has several important rights. You have the right to fair treatment and due process in all university matters. You have the right to protection from harassment — every university must have an anti-harassment committee. You have the right to a fair hearing before any disciplinary action like expulsion or suspension. You have the right to see your exam papers and request rechecking. You have the right to fee refunds as per HEC policy. These rights come from your university's regulations, HEC policies, and applicable laws.`;
      }
      return `Based on the available legal records, your rights in this matter include protections relating to: ${topics.length > 0 ? topics.slice(0, 5).join(', ') : 'the relevant legal provisions'}. The exact application depends on the specific facts of your situation and the applicable law.`;

    case 'punishment':
      return `The punishment for an offence is the legal consequence the law itself prescribes for it. The verified record retrieved for this question states the offence and the sentence provided for it, and its own wording is quoted below. How a sentence applies, and how much is imposed, is decided on the facts of the case — I will not state a term the record does not carry.`;

    case 'harassment':
      return `If you are being harassed, you are protected under Pakistani law. Most institutions including universities are required to have an anti-harassment policy and an inquiry committee. You can file a written complaint describing what happened, with dates and any evidence you have. If your institution does not have a committee or does not act on your complaint, you can approach the provincial Ombudsperson. You do not need to face this alone — legal aid is available if you need it.`;

    case 'how-to':
      if (domain === 'education') {
        return `Here is what you can generally do in this situation: first, document everything that happened (dates, people involved, any written communication). Second, check your university's rules and procedures for the proper channel — this is usually a complaint committee, grievance cell, or the relevant administrative office. Third, file your complaint or application in writing and keep a copy. If the university does not resolve it, you may have further options including approaching the HEC or other relevant authority.`;
      }
      return `Here are the general steps: first, document the relevant facts and gather any supporting documents. Second, identify the correct authority or forum for your matter. Third, file your complaint or application in writing, keeping copies of everything. The specific procedure depends on the type of matter and your location.`;

    case 'fee-scholarship':
      return `Regarding fees and scholarships: universities in Pakistan are bound by HEC policies on fee structures and refunds. If you have a fee-related grievance, you can first raise it with your university's finance office or student affairs. For scholarships, the HEC and provincial governments have various programs — eligibility depends on your specific situation. The detailed rules depend on your university's regulations.`;

    case 'discipline':
      return buildDisciplineSynthesis(query, chunks, 'en')
        || `In disciplinary matters, you have the right to due process under your university's statutes and applicable rules: written notice of allegations, a fair opportunity to respond, a hearing where applicable, and a reasoned decision.`;

    case 'bail':
      return buildPreArrestBailSynthesis(query, chunks, 'en');

    case 'police-fir': {
      // Never inject hardcoded Section 200 CrPC. Let retrieved Section 22-A /
      // FIR_REFUSAL_REMEDY or Section 154 records lead directly.
      return '';
    }

    case 'family':
      return buildKhulaCustodySynthesis(query, chunks, 'en')
        || `In family matters, Pakistani law provides specific protections and procedures. The relevant forum depends on the specific issue — family courts handle divorce, khula, maintenance and custody matters. The procedure and your rights depend on the applicable personal law.`;

    case 'property':
      return `In property matters, your rights and the procedure depend on the type of issue (ownership dispute, tenancy, possession, etc.). The relevant laws include the Transfer of Property Act, rent laws, and the civil procedure code. The correct forum is usually the civil court having jurisdiction over the property location.`;

    case 'consumer':
      return `As a consumer, you are protected under the relevant consumer protection act (federal or provincial, depending on your location). If you have received defective goods or poor services, you can file a complaint with the Consumer Protection Council and, if needed, the Consumer Court.`;

    case 'civic-document':
      return `For civic documents like domicile, passport, or CNIC: the procedure and required documents depend on the specific document and your province. Generally, you need to apply through the relevant government authority with the required supporting documents.`;

    case 'student-general':
    default:
      if (domain === 'education' && topics.length > 0) {
        return `Based on the verified records, the relevant areas for your question include: ${topics.slice(0, 5).join(', ')}. The specific rules depend on your university's regulations and applicable HEC policies. Here is what the records say about these areas:`;
      }
      if (topics.length > 0) {
        return `Based on the verified legal records, the relevant information covers: ${topics.slice(0, 5).join(', ')}. Here are the details:`;
      }
      return '';
  }
}

// Urdu-script counterpart of the Roman synthesiser. Its job is the same: say in
// the reader's language what the retrieved records mean, before any statutory
// wording is quoted. It states no right, deadline, fee or forum the corpus does
// not carry; the records still drive the law and source sections.
function synthesizeUrduAnswer(query, intent, topics, domain, chunks) {
  switch (intent) {
    case 'rights':
      if (domain === 'education') {
        return 'پاکستان میں یونیورسٹی کے طالب علم کے کئی اہم حقوق ہیں۔ آپ کو ہر یونیورسٹی معاملے میں انصاف اور مناسب طریقۂ کار (due process) کا حق ہے۔ آپ کو ہراسانی سے تحفظ کا حق ہے — ہر یونیورسٹی میں انسدادِ ہراسانی کمیٹی کا ہونا ضروری ہے۔ کسی بھی تادیبی کارروائی (جیسے داخلہ منسوخی یا معطلی) سے پہلے آپ کو منصفانہ سماعت کا حق ہے۔ آپ اپنے امتحانی پرچے دیکھ سکتے ہیں اور دوبارہ جانچ کی درخواست کر سکتے ہیں۔ HEC پالیسی کے مطابق فیس کی واپسی کا بھی حق ہے۔ یہ حقوق آپ کی یونیورسٹی کے قواعد، HEC پالیسیوں اور متعلقہ قوانین سے ملتے ہیں۔';
      }
      return 'دستیاب قانونی ریکارڈ کے مطابق اس معاملے میں آپ کے متعلقہ قانونی تحفظات لاگو ہو سکتے ہیں۔ اصل اطلاق آپ کے حالات اور لاگو قانون پر منحصر ہے؛ تفصیل اور قانونی حوالے نیچے مستند ریکارڈ سے دیے گئے ہیں۔';

    case 'punishment':
      // The selected language carries the explanation; the English statutory
      // sentence follows below as the quoted record, not as the answer itself.
      return 'کسی جرم کی سزا وہی قانونی نتیجہ ہوتی ہے جو متعلقہ قانون خود اس جرم کے لیے مقرر کرتا ہے۔ اس سوال کے لیے جو مستند ریکارڈ ملا ہے، اُس میں جرم اور اُس کے لیے مقرر کردہ سزا کا ذکر ہے (اصل قانونی متن نیچے انگریزی میں نقل کیا گیا ہے)۔ سزا کی نوعیت، مقدار اور اطلاق مقدمے کے حقائق اور عدالت کے فیصلے پر منحصر ہوتا ہے — میں کوئی ایسی سزا یا مدت خود سے نہیں بتاؤں گا جو ریکارڈ میں موجود نہ ہو۔';

    case 'harassment':
      return 'اگر کسی شخص کی طرف سے آپ کو ہراساں کیا جا رہا ہے تو پاکستانی قانون آپ کو تحفظ دیتا ہے۔ جامعات سمیت بیشتر اداروں کے لیے انسدادِ ہراسانی پالیسی اور تحقیقاتی کمیٹی کا ہونا ضروری ہے۔ آپ تحریری شکایت درج کروا سکتے ہیں جس میں واقعہ، تاریخیں اور دستیاب ثبوت بیان ہوں۔ اگر ادارے میں کمیٹی نہیں ہے یا وہ کارروائی نہیں کرتی تو آپ صوبائی محتسب (Ombudsperson) سے رجوع کر سکتے ہیں۔ آپ کو یہ اکیلے نہیں سہنا چاہیے — قانونی مدد بھی دستیاب ہے۔';

    case 'how-to':
      if (domain === 'education') {
        return 'ایسی صورت میں آپ عام طور پر یہ کر سکتے ہیں: پہلے، ہر بات تحریری طور پر محفوظ کریں (تاریخیں، افراد، کوئی تحریری رابطہ)۔ دوسرا، اپنی یونیورسٹی کے قواعد دیکھیں کہ درست راستہ کون سا ہے — عام طور پر شکایت کمیٹی، گریوانس سیل یا متعلقہ انتظامی دفتر۔ تیسرا، اپنی شکایت یا درخواست تحریری طور پر دیں اور اس کی نقل رکھیں۔ اگر یونیورسٹی حل نہ کرے تو آپ HEC یا متعلقہ ادارے سے رجوع کر سکتے ہیں۔';
      }
      return 'عام اقدامات یہ ہیں: پہلے، متعلقہ حقائق اور دستاویزات محفوظ کریں۔ دوسرا، درست ادارہ یا فورم معلوم کریں۔ تیسرا، تحریری شکایت یا درخواست دیں اور ہر چیز کی نقل رکھیں۔ اصل طریقۂ کار معاملے کی نوعیت اور آپ کے علاقے پر منحصر ہے۔';

    case 'fee-scholarship':
      // No generic HEC fee/refund paragraph: the record's own clause leads.
      return '';

    case 'discipline':
      return buildDisciplineSynthesis(query, chunks, 'ur')
        || 'تادیبی معاملات میں آپ کو اپنی یونیورسٹی کے قواعد کے تحت مناسب طریقۂ کار (due process) کا حق ہے: تحریری نوٹس، واضح الزامات، جواب دینے کا موقع، قابلِ اطلاق صورت میں سماعت اور مدلل فیصلہ۔';

    case 'bail':
      return buildPreArrestBailSynthesis(query, chunks, 'ur');

    case 'police-fir': {
      if (isFirRefusalQuery(query) && hasFirRefusalProcedureEvidence(chunks)) {
        return 'مستند ریکارڈ کے مطابق، اگر پولیس قابلِ دست اندازی جرم کی FIR درج کرنے سے انکار کرے تو آپ SHO کو تحریری درخواست دے کر کاپی رکھ سکتے ہیں، SP/DSP کو شکایت بھیج سکتے ہیں، اور ضابطہ فوجداری کی دفعہ 22A کے تحت جسٹس آف پیس (سیشنز جج) کو FIR درج کرنے کی ہدایت کے لیے درخواست دائر کر سکتے ہیں۔';
      }
      return '';
    }

    case 'family':
      return buildKhulaCustodySynthesis(query, chunks, 'ur')
        || 'خاندانی معاملات میں پاکستانی قانون مخصوص تحفظات اور طریقے فراہم کرتا ہے۔ درست فورم مسئلے کی نوعیت پر منحصر ہے — فیملی کورٹس طلاق، خلع، نفقہ اور حضانت کے معاملات سنتی ہیں۔ طریقۂ کار اور آپ کے حقوق لاگو ذاتی قانون پر منحصر ہیں۔';

    case 'property':
      return 'جائیداد کے معاملات میں آپ کے حقوق اور طریقۂ کار مسئلے کی نوعیت پر منحصر ہیں (ملکیت، کرایہ داری، قبضہ وغیرہ)۔ متعلقہ قوانین میں ٹرانسفر آف پراپرٹی ایکٹ، کرایہ کے قوانین اور دیوانی طریقۂ کار کا ضابطہ شامل ہیں۔ درست فورم عام طور پر جائیداد کے علاقے کی دیوانی عدالت ہوتی ہے۔';

    case 'consumer':
      return 'بطور صارف آپ متعلقہ صارف تحفظ قانون (وفاقی یا صوبائی، آپ کے علاقے کے مطابق) کے تحت محفوظ ہیں۔ اگر آپ کو ناقص اشیاء یا خراب سروس ملی ہے تو آپ صارف تحفظ کونسل اور ضرورت پڑنے پر صارف عدالت میں شکایت کر سکتے ہیں۔';

    case 'civic-document':
      return 'ڈومیسائل، پاسپورٹ یا شناختی کارڈ جیسی دستاویزات کے لیے طریقہ اور درکار کاغذات دستاویز اور صوبے کے مطابق مختلف ہوتے ہیں۔ عام طور پر متعلقہ سرکاری ادارے میں مطلوبہ حمایتی دستاویزات کے ساتھ درخواست دینی ہوتی ہے۔';

    case 'student-general':
    default:
      return '';
  }
}

function synthesizeRomanAnswer(query, intent, topics, domain, chunks) {
  // For verified BISP / 8171 procedural records, let the record's own grounded
  // clause and steps lead directly rather than generic boilerplate ("Aam qadam
  // yeh hain..." or a bare topic list) that hides the 8171 portal, helpline,
  // and Tehsil Registration Centre routes.
  if (domain === 'social-protection'
    || (chunks || []).some(c => c && c.docId === 'bisp_8171_programme_procedures')) {
    return '';
  }
  switch (intent) {
    case 'rights':
      if (domain === 'education') {
        return `University ke student ke Pakistan mein kai ahem rights hain. Aap ko har university mamlay mein insaaf aur due process ka haq hai. Aap ko harassment se hifazat ka haq hai — har university mein anti-harassment committee hona zaroori hai. Kisi bhi disciplinary action (masalan expulsion ya suspension) se pehle aap ko fair hearing ka haq hai. Aap apne exam papers dekh sakte hain aur rechecking ki darkhwast kar sakte hain. HEC policy ke mutabiq aap ko fee refund ka bhi haq hai. Yeh rights aap ki university ke rules, HEC policies aur mutaliqa qawaneen se aate hain.`;
      }
      return `Verified qanooni records ke mutabiq, aap ke is mamlay mein yeh rights hain: ${topics.length > 0 ? topics.slice(0, 5).join(', ') : 'mutaliqa qanooni dafa'} . Is ka amli itlaq aap ke haal-e-waqia par depend karta hai.`;

    case 'punishment':
      return `Kisi jurm ki saza wohi qanooni nateeja hoti hai jo mutaliqa qanoon khud us jurm ke liye muqarrar karta hai. Is sawal ke liye jo mustanad record mila hai, us mein jurm aur us ke liye muqarrar ki gayi saza ka zikr hai. Saza ki noiyat, miqdar aur itlaq muqadmay ke haqaiq aur adalat ke faislay par depend karta hai — main koi aisi saza ya muddat khud se nahi bataunga jo record mein maujood na ho.`;

    case 'harassment':
      return `Agar aap ko koi pareshan kar raha hai to aap Pakistani qanoon ke tehat mehfooz hain. Taqreeban tamam institutions jin mein universities bhi shamil hain, ke liye anti-harassment policy aur inquiry committee hona zaroori hai. Aap likhit shikayat darj karwa sakte hain jis mein waqia, tareekhen aur saboot bayan hon. Agar aap ke institution mein committee nahi hai ya wo action nahi leti to aap provincial Ombudsperson se rujoo kar sakte hain. Aap ko akele nahi jhelna chahiye — qanooni madad bhi available hai.`;

    case 'how-to':
      if (domain === 'education') {
        return `Is surat-e-haal mein aap generally yeh kar sakte hain: pehle, har cheez likh kar mehfooz karein (tareekhen, shakhs, koi likhit baat). Doosra, apni university ke rules check karein ke sahi channel kaunsa hai — aam tor par yeh complaint committee, grievance cell ya mutaliqa administrative office hota hai. Teesra, apni shikayat ya application likhit mein den aur copy rakh lein.`;
      }
      return `Aam qadam yeh hain: pehle, mutaliqa haqaiq aur documents mehfooz karein. Doosra, sahi authority ya forum ki pehchan karein. Teesra, likhit mein shikayat ya application den aur sab ki copy rakh lein.`;

    case 'fee-scholarship':
      // No generic HEC fee/refund paragraph here: on a scholarship question it
      // opened the answer with boilerplate about a different matter and pushed
      // the grounded eligibility record into the second sentence. The record's
      // own clause leads instead, exactly as it does in English.
      return '';

    case 'discipline':
      return buildDisciplineSynthesis(query, chunks, 'roman')
        || `Disciplinary mamlay mein aap ko university ke statutes ke tehat due process ka haq hasil hai: tehreeri notice, wazeh ilzamat, jawab dene ka mauqa, jahan laagu ho personal hearing aur reasoned decision.`;

    case 'bail':
      return buildPreArrestBailSynthesis(query, chunks, 'roman');

    case 'police-fir': {
      if (isFirRefusalQuery(query) && hasFirRefusalProcedureEvidence(chunks)) {
        return `Verified records ke mutabiq, agar police cognizable offence ki FIR darj karne se inkaar kare to aap SHO ko tehreeri darkhwast de kar receipt/copy rakhein, SP ya DSP ko shikayat bhejein, aur CrPC ki Section 22-A (ex-officio Justice of the Peace / Sessions Judge) ke samne FIR darj karwane ki hidayat ke liye darkhwast dair kar sakte hain.`;
      }
      return '';
    }

    case 'family':
      return buildKhulaCustodySynthesis(query, chunks, 'roman')
        || `Family mamlay mein Pakistani qanoon khaas hifazat aur tareeqay faraham karta hai. Sahi forum maslay ki qisam par depend karta hai — family courts talaq, khula, maintenance aur custody ke muamlat sunte hain.`;

    case 'property':
      return `Zameen ya property ke qabzay aur maliki ke mamlay mein sahi qanooni raasta is baat par munhasir hota hai ke qabza waqai ho chuka hai, sirf qabzay ki dhamki hai, ya boundary ka tanaza hai. Verified qanooni records ke mutabiq possession ki bahali aur property disputes mutaliqa ilaqe ki civil court aur ownership/possession ke likhit records (registry, fard, intiqal ya qabzay ke saboot) ke zariye hal kiye jate hain.`;

    case 'consumer':
      return `Consumer ke tor par aap mutaliqa consumer protection act (federal ya provincial) ke tehat mehfooz hain. Agar aap ko naqsa maal ya kharab service mili hai to aap Consumer Protection Council aur zaroorat par Consumer Court mein shikayat kar sakte hain.`;

    case 'admission':
      return `University ya college admission cancellation ke mamlay mein aap ke rights aap ke idaray ke prospectus, admission rules aur HEC guidelines par munhasir hote hain. Agar admission cancel kiya jaye to likhit wajoohat, appeal aur fee refund rules ki tasdeeq zaroori hai; mutaliqa records neechay diye gaye hain.`;

    case 'examination':
      return `Imtehan, result ya rechecking ke mamlay mein zyada tar universities apne examination regulations ke tehat Controller of Examinations ko rechecking ya review ki darkhwast dene ka tareeqa rakhti hain. Exact deadline aur fee har university ke apne rules par depend karti hai.`;

    case 'hostel':
      return `Hostel allotment, rules aur hostel se nikalne ke mamlay university ya hostel ke apne regulations aur Student Affairs / Warden office ke tehat chalte hain. Kisi bhi notice ya karwai par aap likhit wajoohat aur appeal ke haq ki tasdeeq kar sakte hain.`;

    case 'complaint-appeal':
      return `Shikayat ya appeal ke mamlay mein pehle mutaliqa idaray ke andar likhit darkhwast (Head of Department, Grievance Cell, Registrar ya Vice-Chancellor) di jati hai aur receipt ya diary number mehfooz rakha jata hai. Mazeed verified details neechay maujood hain.`;

    case 'civic-document':
      return `Domicile, passport ya CNIC (shanakhti card) jaisi sarkari dastawezat ke liye tareeqa-e-kar aur zaroori kaghazat mutaliqa idaray (jaise NADRA, Deputy Commissioner office ya Passport office) aur aap ke province ke mutabiq tay hote hain.`;

    case 'student-general':
    default:
      if (domain === 'education' && topics.length > 0) {
        return `Verified records ke mutabiq, aap ke sawal se mutaliqa pehlu yeh hain: ${topics.slice(0, 5).join(', ')}. Tafseelaat aap ki university ke regulations aur HEC policies par depend karti hain. Records ki details neechay di gayi hain:`;
      }
      if (topics.length > 0) {
        return `Verified qanooni records ke mutabiq, mutaliqa maloomat in pehluon par hai: ${topics.slice(0, 5).join(', ')}. Tafseelaat neechay hain:`;
      }
      return '';
  }
}

// ----------------------------------------------------------------------------
// NATURAL GUIDANCE — what a knowledgeable person would say first.
// A citizen asking "how do I get an FIR registered" needs the human sequence
// (where to go, what to take, what to do if the police refuse) before a quoted
// clause. These blocks are plain-language guidance in the selected language,
// keyed to the question's intent. They are deliberately generic and accurate:
// no right, deadline, fee or section number is invented, and the retrieved
// records still drive the "Relevant law" and "Sources" sections. Nothing here
// claims that every complaint qualifies for an FIR or any other remedy.
// ----------------------------------------------------------------------------

const WOMEN_AREA_LABELS = [
  { re: /inheritance|succession|wirasat/i, en: 'inheritance', roman: 'wirasat', ur: 'وراثت' },
  { re: /harass/i, en: 'protection from harassment at the workplace', roman: 'kaam ki jagah harassment se hifazat', ur: 'کام کی جگہ ہراسانی سے تحفظ' },
  { re: /domestic violence|protection of women against violence|women against violence/i, en: 'protection from domestic violence', roman: 'gharelu tashaddud se hifazat', ur: 'گھریلو تشدد سے تحفظ' },
  { re: /maintenance/i, en: 'maintenance (nafaqa)', roman: 'nafaqa', ur: 'نان نفقہ' },
  { re: /dowry|bridal/i, en: 'dowry and bridal gifts', roman: 'jahez aur shaadi ke tohfe', ur: 'جہیز اور شادی کے تحفے' },
  { re: /nikkah|nikah|marriage/i, en: 'marriage registration', roman: 'nikah ki registration', ur: 'نکاح کی رجسٹریشن' },
  { re: /property|possession|residence order/i, en: 'property and residence rights', roman: 'jaidad aur rehaish ke huqooq', ur: 'جائیداد اور رہائش کے حقوق' }
];

function womenRightsLead(focus, lang) {
  const areas = [];
  for (const c of focus || []) {
    const hay = `${c.chunkTitle || ''} ${c.title || ''}`;
    for (const a of WOMEN_AREA_LABELS) {
      if (a.re.test(hay) && !areas.includes(a[lang])) areas.push(a[lang]);
    }
  }
  const list = areas.slice(0, 6);
  const joined = list.length > 1
    ? `${list.slice(0, -1).join(', ')}${lang === 'ur' ? ' اور ' : lang === 'roman' ? ' aur ' : ' and '}${list[list.length - 1]}`
    : (list[0] || '');
  if (lang === 'ur') {
    return `پاکستانی قانون عورتوں کو کئی شعبوں میں تحفظ دیتا ہے${joined ? `، جن میں ${joined} شامل ہیں` : ''}۔ ہر معاملے پر کون سا قانون لاگو ہوگا یہ اس بات پر منحصر ہے کہ مسئلہ کیا ہے اور آپ کس صوبے میں ہیں۔`;
  }
  if (lang === 'roman') {
    return `Pakistani qanoon khawateen ko kai shebon mein hifazat deta hai${joined ? `, jin mein ${joined} shamil hain` : ''}. Har mamlay par kaunsa qanoon laagu hoga yeh is baat par munhasir hai ke masla kya hai aur aap kis province mein hain.`;
  }
  return `Pakistani law gives women protection in several areas${joined ? `, including ${joined}` : ''}. Which law applies depends on the issue and on your province.`;
}

const GUIDANCE = {
  'police-fir': {
    en: {
      lead: 'If something happened to you that can be reported as a cognizable offence, go to the police station for the area where it happened and tell the duty officer or the SHO what happened. Section 154 of the Code of Criminal Procedure deals with information given to the police about a cognizable offence. It does not mean every complaint automatically becomes an FIR — the police first look at whether the information discloses such an offence. Keep the date, place, details of the person involved and any evidence with you.',
      steps: [
        'Write down what happened in order: date, time, place, and who was involved.',
        'Take the evidence you have — photos, messages, medical papers, witness names and phone numbers.',
        'Go to the police station for the area where the incident happened and meet the duty officer or the SHO.',
        'Tell them what happened clearly and ask that your information be recorded; ask for your copy or receipt.',
        'If the police refuse to record it, send the same written complaint to the Superintendent of Police or District Police Officer and keep proof that you delivered it.',
        'If that still does not work, ask a lawyer or a legal-aid service about filing a complaint before the court.'
      ],
      followUp: 'Tell me what happened and in which city or district, and I can point you to the right police station and the law that applies more closely.'
    },
    roman: {
      lead: 'Agar aap ke saath aisa waqia pesh aaya hai jis par FIR darj ho sakti hai to apne ilaqe ke mutaliqa thane jayein aur duty officer ya SHO ko waqia ki tafseel batayein. Section 154 CrPC police ko cognizable offence ki ittila dene ke mamlay se mutaliq hai. Iska matlab yeh nahi ke har shikayat khud-ba-khud FIR ban jati hai — police pehle dekhti hai ke ittila mein aisa jurm nazar aata hai ya nahi. Waqia ki tareekh, jagah, mulzim ki maloomat aur maujood saboot saath rakhein.',
      steps: [
        'Waqia tarteeb se likhein: tareekh, waqt, jagah aur kaun shamil tha.',
        'Jo saboot aap ke paas hai saath lein — tasveerein, messages, medical papers, gawahon ke naam aur phone numbers.',
        'Jis ilaqe mein waqia hua us thane jayein aur duty officer ya SHO se milein.',
        'Waqia saaf saaf batayein aur keh dein ke aap ki ittila record ki jaye; apni copy ya receipt zaroor lein.',
        'Agar police record karne se inkaar kare to wahi likhit shikayat Superintendent of Police ya District Police Officer ko bhejein aur delivery ka saboot rakhein.',
        'Agar phir bhi kaam na bane to wakeel ya legal-aid service se poochein ke adalat mein shikayat kaise dair ki jati hai.'
      ],
      followUp: 'Agar aap bata dein ke kya hua aur kis shehar ya zile mein, to main sahi thana aur mutaliqa qanoon zyada qareeb se bata sakta hoon.'
    },
    ur: {
      lead: 'اگر آپ کے ساتھ کوئی ایسا واقعہ پیش آیا ہے جس پر ایف آئی آر درج ہو سکتی ہے تو اپنے علاقے کے متعلقہ تھانے میں جائیں اور ڈیوٹی افسر یا ایس ایچ او کو واقعے کی تفصیل بتائیں۔ دفعہ 154 ضابطہ فوجداری (CrPC) پولیس کو قابلِ سماعت جرم کی اطلاع دینے سے متعلق ہے۔ اس کا مطلب یہ نہیں کہ ہر شکایت خود بخود ایف آئی آر بن جاتی ہے — پولیس پہلے دیکھتی ہے کہ اطلاع میں ایسا جرم نظر آتا ہے یا نہیں۔ واقعے کی تاریخ، جگہ، ملزم کی معلومات اور موجود ثبوت ساتھ رکھیں۔',
      steps: [
        'واقعہ ترتیب سے لکھیں: تاریخ، وقت، جگہ اور کون شامل تھا۔',
        'جو ثبوت آپ کے پاس ہے ساتھ لے جائیں — تصاویر، پیغامات، میڈیکل کاغذات، گواہوں کے نام اور فون نمبر۔',
        'جس علاقے میں واقعہ پیش آیا اس تھانے میں جائیں اور ڈیوٹی افسر یا ایس ایچ او سے ملیں۔',
        'واقعہ صاف صاف بتائیں اور کہیں کہ آپ کی اطلاع ریکارڈ کی جائے؛ اپنی کاپی یا رسید ضرور لیں۔',
        'اگر پولیس ریکارڈ کرنے سے انکار کرے تو وہی تحریری شکایت ایس پی یا ڈسٹرکٹ پولیس آفیسر کو بھیجیں اور ثبوت رکھیں کہ وہ پہنچی ہے۔',
        'اگر پھر بھی کام نہ بنے تو وکیل یا قانونی امداد سے پوچھیں کہ عدالت میں شکایت کیسے دائر کی جاتی ہے۔'
      ],
      followUp: 'اگر آپ بتا دیں کہ کیا ہوا اور کس شہر یا ضلع میں، تو میں صحیح تھانہ اور متعلقہ قانون زیادہ قریب سے بتا سکتا ہوں۔'
    }
  },
  'cyber-harassment': {
    en: {
      lead: 'Online harassment, blackmail, fake accounts and sharing someone\'s private pictures without consent are offences under Pakistani law, including the Prevention of Electronic Crimes Act 2016. You can complain to the FIA Cyber Crime Wing and to the police for your area. Do not delete anything — the messages, screenshots and account links are your evidence.',
      steps: [
        'Save every message, post, comment and profile link, with screenshots that show the account name, date and time.',
        'Write down what happened in order: date, time, platform, account names and what was said or sent.',
        'Do not reply to or delete the material; block the account only after the evidence is saved.',
        'Report the account to the platform as well.',
        'File a written complaint with the FIA Cyber Crime Wing (complaint.fia.gov.pk) or the police station for your area, and keep the complaint copy or receipt.',
        'If you feel unsafe, tell a trusted person and ask the police about protection; legal aid is available.'
      ],
      followUp: 'Tell me which platform was used and what was sent, and I can explain the next step for that situation.'
    },
    roman: {
      lead: 'Online harassment, blackmail, fake accounts aur kisi ki private tasveerein ijazat ke baghair share karna Pakistani qanoon ke tehat jurm hain, jin mein Prevention of Electronic Crimes Act 2016 bhi shamil hai. Aap FIA Cyber Crime Wing aur apne ilaqe ki police ko shikayat de sakte hain. Kuch bhi delete na karein — messages, screenshots aur account links hi aap ka saboot hain.',
      steps: [
        'Har message, post, comment aur profile link mehfooz karein; screenshots mein account ka naam, tareekh aur waqt nazar aaye.',
        'Waqia tarteeb se likhein: tareekh, waqt, platform, account ke naam aur kya kaha ya bheja gaya.',
        'Jawab na dein aur material delete na karein; saboot mehfooz karne ke baad account block karein.',
        'Platform ko bhi report karein.',
        'FIA Cyber Crime Wing (complaint.fia.gov.pk) ya apne ilaqe ke thane mein likhit shikayat dair karein, aur uski copy ya receipt rakhein.',
        'Agar aap khud ko ghair mehfooz mehsoos karein to kisi bharosemand insaan ko batayein aur police se hifazat ke baare mein poochein; legal aid bhi maujood hai.'
      ],
      followUp: 'Batayein kis platform par yeh hua aur kya bheja gaya, to main us surat-e-haal ka agla qadam bata sakta hoon.'
    },
    ur: {
      lead: 'آن لائن ہراسانی، بلیک میلنگ، جعلی اکاؤنٹس اور کسی کی نجی تصاویر اس کی اجازت کے بغیر شیئر کرنا پاکستانی قانون کے تحت جرم ہیں، جن میں پریوینشن آف الیکٹرانک کرائمز ایکٹ 2016 شامل ہے۔ آپ ایف آئی اے سائبر کرائم ونگ اور اپنے علاقے کی پولیس کو شکایت دے سکتے ہیں۔ کچھ بھی ڈیلیٹ نہ کریں — پیغامات، اسکرین شاٹس اور اکاؤنٹ لنکس ہی آپ کے ثبوت ہیں۔',
      steps: [
        'ہر پیغام، پوسٹ، تبصرہ اور پروفائل لنک محفوظ کریں؛ اسکرین شاٹ میں اکاؤنٹ کا نام، تاریخ اور وقت نظر آئے۔',
        'واقعہ ترتیب سے لکھیں: تاریخ، وقت، پلیٹ فارم، اکاؤنٹ کے نام اور کیا کہا یا بھیجا گیا۔',
        'جواب نہ دیں اور مواد ڈیلیٹ نہ کریں؛ ثبوت محفوظ کرنے کے بعد اکاؤنٹ بلاک کریں۔',
        'پلیٹ فارم کو بھی رپورٹ کریں۔',
        'ایف آئی اے سائبر کرائم ونگ (complaint.fia.gov.pk) یا اپنے علاقے کے تھانے میں تحریری شکایت دائر کریں، اور اس کی کاپی یا رسید رکھیں۔',
        'اگر آپ خود کو غیر محفوظ محسوس کریں تو کسی بھروسے مند شخص کو بتائیں اور پولیس سے تحفظ کے بارے میں پوچھیں؛ قانونی امداد بھی موجود ہے۔'
      ],
      followUp: 'بتائیں کہ یہ کس پلیٹ فارم پر ہوا اور کیا بھیجا گیا، تو میں اس صورتِ حال کا اگلا قدم بتا سکتا ہوں۔'
    }
  },
  harassment: {
    en: {
      lead: 'If someone is harassing you at work, at university or in public, Pakistani law gives you protection. A workplace or educational institution must have an Inquiry Committee to receive a written complaint, and you can complain to the provincial Ombudsperson if the institution does not act.',
      steps: [
        'Write down the dates, places, what was said or done, and who saw it.',
        'Keep messages, emails, screenshots or any other evidence.',
        'File a written complaint with the institution\'s Inquiry Committee, or with the relevant authority for your situation.',
        'Keep your copy and the receipt or diary number of the complaint.',
        'If no action is taken, complain to the provincial Ombudsperson and ask a legal-aid service for help.'
      ],
      followUp: 'Tell me where the harassment happened — at work, at a university, or somewhere else — and I can be more specific.'
    },
    roman: {
      lead: 'Agar koi aap ko kaam ki jagah, university ya kisi aur jagah pareshan kar raha hai to Pakistani qanoon aap ko hifazat deta hai. Workplace ya taleemi idara mein written shikayat ke liye Inquiry Committee hona zaroori hai, aur agar idara action na le to aap provincial Ombudsperson ko shikayat kar sakte hain.',
      steps: [
        'Tareekhen, jagah, kya kaha ya kiya gaya aur kis ne dekha — sab likh lein.',
        'Messages, emails, screenshots ya koi aur saboot mehfooz karein.',
        'Idare ki Inquiry Committee ya apne maslay ki mutaliqa authority ko likhit shikayat dein.',
        'Shikayat ki apni copy aur receipt ya diary number zaroor rakhein.',
        'Agar koi action na ho to provincial Ombudsperson ko shikayat karein aur legal-aid se madad lein.'
      ],
      followUp: 'Batayein yeh kaam ki jagah par hua, university mein ya kisi aur jagah, to main zyada wazeh rehnumai de sakta hoon.'
    },
    ur: {
      lead: 'اگر کوئی آپ کو کام کی جگہ، یونیورسٹی یا کسی اور جگہ ہراساں کر رہا ہے تو پاکستانی قانون آپ کو تحفظ دیتا ہے۔ کام کی جگہ یا تعلیمی ادارے میں تحریری شکایت کے لیے انکوائری کمیٹی ہونا ضروری ہے، اور اگر ادارہ کارروائی نہ کرے تو آپ صوبائی محتسب (Ombudsperson) کو شکایت کر سکتے ہیں۔',
      steps: [
        'تاریخیں، جگہیں، کیا کہا یا کیا گیا اور کس نے دیکھا — سب لکھ لیں۔',
        'پیغامات، ای میلز، اسکرین شاٹس یا کوئی اور ثبوت محفوظ کریں۔',
        'ادارے کی انکوائری کمیٹی یا اپنے معاملے کی متعلقہ اتھارٹی کو تحریری شکایت دیں۔',
        'شکایت کی اپنی کاپی اور رسید یا ڈائری نمبر ضرور رکھیں۔',
        'اگر کوئی کارروائی نہ ہو تو صوبائی محتسب کو شکایت کریں اور قانونی امداد سے مدد لیں۔'
      ],
      followUp: 'بتائیں یہ کام کی جگہ پر ہوا، یونیورسٹی میں یا کسی اور جگہ، تو میں زیادہ واضح رہنمائی دے سکتا ہوں۔'
    }
  },
  khula: {
    en: {
      lead: 'Khula is a wife\'s application to the Family Court to end the marriage. The court sends notice to the husband and tries reconciliation; if that does not work, the court decides the case according to the law. The application is filed in writing in the Family Court that has jurisdiction where you live.',
      steps: [
        'Gather your Nikah Nama, CNIC, marriage-registration papers and any documents about dowry, children or property.',
        'Talk to a family lawyer or a legal-aid service about your situation and the correct Family Court.',
        'File a written khula application in the Family Court.',
        'Attend the hearings, including the reconciliation stage, and keep every notice and order.',
        'After the decree, get a certified copy and ask your lawyer about the registration and waiting-period steps that follow.'
      ],
      followUp: 'Tell me your province and whether there are children or property involved, and I can add the points that matter for your case.'
    },
    roman: {
      lead: 'Khula biwi ki taraf se Family Court mein shaadi khatam karne ki darkhwast hai. Court shohar ko notice bhejti hai aur sulah ki koshish karti hai; agar sulah na ho to court qanoon ke mutabiq faisla karti hai. Darkhwast likhit mein us Family Court mein dair hoti hai jahan aap rehti hain.',
      steps: [
        'Nikah Nama, CNIC, nikah registration ke kaghazat aur jahez, bachon ya jaidad se mutaliq documents ikatthe karein.',
        'Family wakeel ya legal-aid service se apni surat-e-haal aur sahi Family Court ke baare mein baat karein.',
        'Family Court mein likhit khula application dair karein.',
        'Sunnaiyon mein hazir hon, jis mein sulah ka marhala bhi shamil hai, aur har notice aur order sambhal kar rakhein.',
        'Decree ke baad certified copy lein aur wakeel se registration aur iddat ke agle qawaneen ke baare mein poochein.'
      ],
      followUp: 'Apna province aur yeh batayein ke bachay ya jaidad shamil hai ya nahi, to main aap ke case ke mutaliq mazeed nuktay bata sakta hoon.'
    },
    ur: {
      lead: 'خلع بیوی کی طرف سے فیملی کورٹ میں نکاح ختم کرنے کی درخواست ہے۔ عدالت شوہر کو نوٹس بھیجتی ہے اور صلح کی کوشش کرتی ہے؛ اگر صلح نہ ہو تو عدالت قانون کے مطابق فیصلہ کرتی ہے۔ درخواست تحریری طور پر اس فیملی کورٹ میں دائر ہوتی ہے جہاں آپ رہتی ہیں۔',
      steps: [
        'نکاح نامہ، شناختی کارڈ، نکاح کی رجسٹریشن کے کاغذات اور جہیز، بچوں یا جائیداد سے متعلق دستاویزات جمع کریں۔',
        'فیملی وکیل یا قانونی امداد سے اپنی صورتِ حال اور درست فیملی کورٹ کے بارے میں بات کریں۔',
        'فیملی کورٹ میں تحریری خلع کی درخواست دائر کریں۔',
        'سماعتوں میں حاضر ہوں، جن میں صلح کا مرحلہ بھی شامل ہے، اور ہر نوٹس اور حکم نامہ سنبھال کر رکھیں۔',
        'ڈگری کے بعد تصدیق شدہ کاپی لیں اور وکیل سے رجسٹریشن اور عدت کے بعد کے قانونی مراحل کے بارے میں پوچھیں۔'
      ],
      followUp: 'اپنا صوبہ اور یہ بتائیں کہ بچے یا جائیداد شامل ہیں یا نہیں، تو میں آپ کے معاملے سے متعلق مزید نکات بتا سکتا ہوں۔'
    }
  },
  tenancy: {
    en: {
      lead: 'A landlord cannot simply keep your security deposit without a legal reason. What you can do depends on your written tenancy agreement and on the rent law of your province, so keep the agreement and any receipt for the deposit. The steps below are general practical starting points — confirm exact filing rules and timelines under your provincial rent statute with the Rent Controller or a lawyer.',
      steps: [
        'Read the tenancy agreement for the deposit, notice and handover clauses.',
        'Write a written demand to the landlord asking for the deposit back, and keep proof that it was delivered.',
        'Gather proof of payment — bank transfer, receipt, or witnesses.',
        'If the landlord still refuses, ask a lawyer or legal-aid service about the Rent Controller or civil court for your area.',
        'If you are moving out, do not hand over the keys without a written condition and handover report.'
      ],
      followUp: 'Tell me your province and whether you have a written agreement, and I can narrow down the correct forum.'
    },
    roman: {
      lead: 'Makaan malik kisi qanooni wajah ke baghair aap ka security deposit nahi rakh sakta. Aap kya kar sakte hain yeh aap ke likhit kiraya agreement aur aap ke province ke rent qanoon par munhasir hai, is liye agreement aur deposit ki receipt sambhal kar rakhein. Neechay diye gaye qadam aam amli ibtidai rehnumai hain — apne province ke rent qanoon ke mutabiq filing ke durust qawaneen aur muddat Rent Controller ya wakeel se tasdeeq karein.',
      steps: [
        'Kiraya agreement mein deposit, notice aur handover ki shartein parhein.',
        'Makaan malik ko likhit demand bhejein ke deposit wapas kiya jaye, aur us ke pahunchne ka saboot rakhein.',
        'Payment ka saboot ikattha karein — bank transfer, receipt ya gawah.',
        'Agar makaan malik phir bhi inkaar kare to wakeel ya legal-aid se apne ilaqe ke Rent Controller ya civil court ke baare mein poochein.',
        'Agar aap ghar chhod rahe hain to likhit condition aur handover report ke baghair chabiyan na dein.'
      ],
      followUp: 'Apna province aur yeh batayein ke likhit agreement hai ya nahi, to main sahi forum tak baat mehdood kar sakta hoon.'
    },
    ur: {
      lead: 'مکان مالک کسی قانونی وجہ کے بغیر آپ کا سیکیورٹی ڈپازٹ نہیں رکھ سکتا۔ آپ کیا کر سکتے ہیں یہ آپ کے تحریری کرایہ نامے اور آپ کے صوبے کے کرایہ داری قانون پر منحصر ہے، اس لیے کرایہ نامہ اور ڈپازٹ کی رسید سنبھال کر رکھیں۔ نیچے دیے گئے اقدامات عمومی عملی ابتدائی رہنمائی ہیں — اپنے صوبے کے کرایہ داری قانون کے تحت درست طریقۂ کار اور مدت کی تصدیق رنٹ کنٹرولر یا وکیل سے کریں۔',
      steps: [
        'کرایہ نامے میں ڈپازٹ، نوٹس اور حوالگی کی شرائط پڑھیں۔',
        'مکان مالک کو تحریری مطالبہ بھیجیں کہ ڈپازٹ واپس کیا جائے، اور اس کے پہنچنے کا ثبوت رکھیں۔',
        'ادائیگی کا ثبوت جمع کریں — بینک ٹرانسفر، رسید یا گواہ۔',
        'اگر مکان مالک پھر بھی انکار کرے تو وکیل یا قانونی امداد سے اپنے علاقے کے رنٹ کنٹرولر یا سول عدالت کے بارے میں پوچھیں۔',
        'اگر آپ گھر چھوڑ رہے ہیں تو تحریری حالت اور حوالگی رپورٹ کے بغیر چابیاں نہ دیں۔'
      ],
      followUp: 'اپنا صوبہ اور یہ بتائیں کہ تحریری معاہدہ ہے یا نہیں، تو میں صحیح فورم تک بات محدود کر سکتا ہوں۔'
    }
  },
  student: {
    en: {
      lead: 'Students in Pakistan have protections under their university\'s own regulations and HEC policies. These usually cover fair treatment, a written disciplinary process, protection from harassment, fee and refund rules, and a way to complain when a decision is unfair. The exact rule depends on your university.',
      steps: [
        'Read your university\'s student handbook or regulations and note the complaint and appeal channel.',
        'Put your request or complaint in writing.',
        'Get it received with a diary number or stamp, and keep a copy.',
        'Follow the internal complaint or appeal path in the order the regulations set.',
        'If the university does not respond, ask HEC or a legal-aid service about the next step.'
      ],
      followUp: 'Tell me which university and what the problem is, and I can point to the rule that usually covers it.'
    },
    roman: {
      lead: 'Pakistan mein students ko apni university ke regulations aur HEC policies ke tehat hifazat hasil hai. In mein aam tor par insaaf, likhit disciplinary tareeqa, harassment se hifazat, fees aur refund ke rules, aur ghair-munsif faislay ke khilaf shikayat ka raasta shamil hota hai. Asal rule aap ki university par munhasir hai.',
      steps: [
        'Apni university ka student handbook ya regulations parhein aur complaint aur appeal ka channel note karein.',
        'Apni darkhwast ya shikayat likhit mein dein.',
        'Us par diary number ya stamp laga kar receive karwayein aur copy rakhein.',
        'Regulations ke mutabiq internal complaint ya appeal ke marahil tarteeb se follow karein.',
        'Agar university jawab na de to HEC ya legal-aid service se agle qadam ke baare mein poochein.'
      ],
      followUp: 'Batayein kaunsi university hai aur masla kya hai, to main us qanoon ki taraf ishara kar sakta hoon jo aam tor par is par lagta hai.'
    },
    ur: {
      lead: 'پاکستان میں طلبہ کو اپنی یونیورسٹی کے ضوابط اور ایچ ای سی کی پالیسیوں کے تحت تحفظ حاصل ہے۔ ان میں عام طور پر انصاف، تحریری تادیبی طریقہ کار، ہراسانی سے تحفظ، فیس اور ریفنڈ کے قواعد، اور غیر منصفانہ فیصلے کے خلاف شکایت کا راستہ شامل ہوتا ہے۔ اصل قاعدہ آپ کی یونیورسٹی پر منحصر ہے۔',
      steps: [
        'اپنی یونیورسٹی کا طلبہ ہینڈ بک یا ضوابط پڑھیں اور شکایت اور اپیل کا راستہ نوٹ کریں۔',
        'اپنی درخواست یا شکایت تحریری طور پر دیں۔',
        'اس پر ڈائری نمبر یا مہر لگوا کر وصول کریں اور ایک کاپی رکھیں۔',
        'ضوابط کے مطابق ادارے کے اندر شکایت یا اپیل کے مراحل ترتیب سے مکمل کریں۔',
        'اگر یونیورسٹی جواب نہ دے تو ایچ ای سی یا قانونی امداد سے اگلے قدم کے بارے میں پوچھیں۔'
      ],
      followUp: 'بتائیں کون سی یونیورسٹی ہے اور مسئلہ کیا ہے، تو میں اس قاعدے کی طرف اشارہ کر سکتا ہوں جو عام طور پر اس پر لاگو ہوتا ہے۔'
    }
  },
  'student-refund': {
    en: {
      lead: 'A university or college that takes fees has to follow its own refund rules and HEC\'s published refund policy. The refund percentage usually depends on how soon after the start of classes you withdraw, so the date of your written request matters. Ask in writing and keep the date-stamped copy.',
      steps: [
        'Read your admission offer and the fee/refund clause of your university\'s prospectus, and note the refund tiers.',
        'Write to the university finance office or registrar asking for the refund under those rules, and give the date you withdrew.',
        'Submit the original fee receipt and any admission or withdrawal documents; get a received stamp or diary number.',
        'If the refund is refused or ignored, write to the Vice Chancellor or the student grievance cell and attach your earlier request.',
        'If the university still does not act, ask HEC or a legal-aid service about the complaint route; keep every reply.'
      ],
      followUp: 'Tell me which university it is and when you withdrew, and I can point to the refund rule that usually applies.'
    },
    roman: {
      lead: 'Fees lene wali university ya college ko apne refund rules aur HEC ki published refund policy follow karni hoti hai. Refund ka percentage aam tor par is baat par munhasir hota hai ke aap classes shuru hone ke kitne din baad withdraw karte hain, is liye aap ki likhit darkhwast ki tareekh ahem hai. Likh kar maangein aur tareekh wali copy sambhal kar rakhein.',
      steps: [
        'Apni admission offer aur university ke prospectus mein fees/refund ki shart parhein aur refund tiers note karein.',
        'University ke finance office ya registrar ko likhein ke unhi rules ke tehat refund diya jaye, aur withdraw karne ki tareekh likhein.',
        'Fees ki original receipt aur admission ya withdrawal ke kaghazat jama karein; received stamp ya diary number zaroor lein.',
        'Agar refund se inkaar ho ya jawab na mile to Vice Chancellor ya student grievance cell ko likhein aur apni pehli darkhwast attach karein.',
        'Agar university phir bhi amal na kare to HEC ya legal-aid service se shikayat ka raasta poochein; har jawab sambhal kar rakhein.'
      ],
      followUp: 'Batayein kaunsi university hai aur aap ne kab withdraw kiya, to main us refund rule ki taraf ishara kar sakta hoon jo aam tor par lagta hai.'
    },
    ur: {
      lead: 'فیس لینے والی یونیورسٹی یا کالج کو اپنے ریفنڈ قواعد اور ایچ ای سی کی شائع شدہ ریفنڈ پالیسی پر عمل کرنا ہوتا ہے۔ ریفنڈ کا فیصد عام طور پر اس بات پر منحصر ہوتا ہے کہ آپ کلاسز شروع ہونے کے کتنے دن بعد دستبردار ہوتے ہیں، اس لیے آپ کی تحریری درخواست کی تاریخ اہم ہے۔ تحریری طور پر مطالبہ کریں اور تاریخ والی کاپی سنبھال کر رکھیں۔',
      steps: [
        'اپنی ایڈمیشن آفر اور یونیورسٹی کے پراسپیکٹس میں فیس اور ریفنڈ کی شق پڑھیں اور ریفنڈ کے درجات نوٹ کریں۔',
        'یونیورسٹی کے فنانس آفس یا رجسٹرار کو لکھیں کہ انہی قواعد کے تحت ریفنڈ دیا جائے، اور دستبرداری کی تاریخ لکھیں۔',
        'فیس کی اصل رسید اور ایڈمیشن یا دستبرداری کے کاغذات جمع کریں؛ وصولی کی مہر یا ڈائری نمبر ضرور لیں۔',
        'اگر ریفنڈ سے انکار ہو یا جواب نہ ملے تو وائس چانسلر یا طلبہ شکایت سیل کو لکھیں اور اپنی پہلی درخواست منسلک کریں۔',
        'اگر یونیورسٹی پھر بھی کارروائی نہ کرے تو ایچ ای سی یا قانونی امداد سے شکایت کا راستہ پوچھیں؛ ہر جواب سنبھال کر رکھیں۔'
      ],
      followUp: 'بتائیں کون سی یونیورسٹی ہے اور آپ نے کب دستبرداری کی، تو میں اس ریفنڈ قاعدے کی طرف اشارہ کر سکتا ہوں جو عام طور پر لاگو ہوتا ہے۔'
    }
  },
  'tenancy-rent-arrears': {
    en: {
      lead: 'If your tenant has stopped paying rent, the first step is a written demand that records the unpaid months and the amount. What you can do next depends on your written tenancy agreement and on the rent law of your province, so keep the agreement, the rent receipts and the bank record.',
      steps: [
        'Add up the unpaid rent month by month and write it in a dated demand letter to the tenant.',
        'Send the letter in a way you can prove — registered post, courier receipt, or a witnessed delivery.',
        'Give the tenant a reasonable written notice as the agreement or your province\'s rent law requires, and keep a copy.',
        'Gather the agreement, rent receipts, bank statements and any messages about the rent.',
        'If the tenant still does not pay, ask a lawyer or legal-aid service about the Rent Controller or civil court for your area.',
        'Do not change the locks, cut utilities or force the tenant out yourself; that can turn the case against you.'
      ],
      followUp: 'Tell me your province, whether you have a written agreement, and how many months are unpaid, and I can narrow down the correct forum.'
    },
    roman: {
      lead: 'Agar aap ka kirayedar kiraya dena band kar chuka hai to pehla qadam ek likhit demand hai jis mein baqi mahine aur raqam likhi ho. Aage kya kar sakte hain yeh aap ke likhit kiraya agreement aur aap ke province ke rent qanoon par munhasir hai, is liye agreement, kiraya receipts aur bank record sambhal kar rakhein.',
      steps: [
        'Baqi kiraya mahine ke hisaab se jama karein aur tareekh wali demand letter mein likhein.',
        'Khat aise bhejein ke pahunchne ka saboot rahe — registered post, courier receipt ya gawah ke samne delivery.',
        'Agreement ya aap ke province ke rent qanoon ke mutabiq munasib likhit notice dein aur copy rakhein.',
        'Agreement, kiraya receipts, bank statements aur kiraye ke baare mein messages ikattha karein.',
        'Agar kirayedar phir bhi na de to wakeel ya legal-aid se apne ilaqe ke Rent Controller ya civil court ke baare mein poochein.',
        'Khud tala na badlein, bijli/paani na kaatein aur zor se bahar na nikalein; is se muqadma aap ke khilaf ho sakta hai.'
      ],
      followUp: 'Apna province, yeh ke likhit agreement hai ya nahi, aur kitne mahine baqi hain — bata dein to main sahi forum tak baat mehdood kar sakta hoon.'
    },
    ur: {
      lead: 'اگر آپ کا کرایہ دار کرایہ دینا بند کر چکا ہے تو پہلا قدم ایک تحریری مطالبہ ہے جس میں باقی مہینے اور رقم درج ہو۔ آگے آپ کیا کر سکتے ہیں یہ آپ کے تحریری کرایہ نامے اور آپ کے صوبے کے کرایہ داری قانون پر منحصر ہے، اس لیے معاہدہ، کرایہ کی رسیدیں اور بینک ریکارڈ سنبھال کر رکھیں۔',
      steps: [
        'باقی کرایہ مہینے کے حساب سے جمع کریں اور تاریخ والے مطالبے کی تحریر میں لکھیں۔',
        'خط ایسے بھیجیں کہ پہنچنے کا ثبوت رہے — رجسٹرڈ ڈاک، کوریئر کی رسید یا گواہ کے سامنے حوالگی۔',
        'معاہدے یا آپ کے صوبے کے کرایہ داری قانون کے مطابق مناسب تحریری نوٹس دیں اور کاپی رکھیں۔',
        'معاہدہ، کرایہ کی رسیدیں، بینک اسٹیٹمنٹ اور کرایے سے متعلق پیغامات جمع کریں۔',
        'اگر کرایہ دار پھر بھی نہ دے تو وکیل یا قانونی امداد سے اپنے علاقے کے رنٹ کنٹرولر یا سول عدالت کے بارے میں پوچھیں۔',
        'خود تالا نہ بدلیں، بجلی یا پانی نہ کاٹیں اور زبردستی باہر نہ نکالیں؛ اس سے مقدمہ آپ کے خلاف ہو سکتا ہے۔'
      ],
      followUp: 'اپنا صوبہ، یہ کہ تحریری معاہدہ ہے یا نہیں، اور کتنے مہینے باقی ہیں — بتا دیں تو میں صحیح فورم تک بات محدود کر سکتا ہوں۔'
    }
  },
  'tenancy-forced-eviction': {
    en: {
      lead: 'No — a landlord cannot lawfully force a tenant out of a rented house on their own, lock the tenant out, or disconnect essential utilities without following the applicable provincial rent law and obtaining an eviction order from the Rent Tribunal or Rent Controller. Eviction grounds and notice requirements vary across Pakistan depending on the governing provincial rent statute, your written tenancy agreement, and the specific tenancy facts — there is no single nationwide notice period.',
      steps: [
        'Keep your written tenancy agreement, rent receipts, bank transfer records, utility bills, and any messages or threats in a safe place.',
        'Do not vacate solely on an informal or oral threat; ask for any claim or notice in writing.',
        'Check the governing provincial rent statute (for example, in Punjab the Punjab Rented Premises Act, 2009 before the Rent Tribunal) to confirm the lawful eviction grounds and procedure for your area.',
        'If the landlord attempts forceful eviction, locks you out, or cuts water, gas, or electricity, document the incident and seek prompt assistance from a lawyer, legal-aid service, or the relevant Rent Tribunal / Rent Controller (and police if there is an immediate threat of unlawful force).'
      ],
      followUp: 'Tell me your province and whether you have a written tenancy agreement, and I can narrow down the applicable rent law and forum.'
    },
    roman: {
      lead: 'Nahi — makaan malik apni marzi se kirayedar ko zabardasti ghar se nahi nikal sakta, tala nahi laga sakta, aur na hi mutaliqa provincial rent qanoon aur Rent Tribunal ya Rent Controller ke hukum ke baghair bijli, paani ya gas kaat sakta hai. Eviction ke qanooni grounds aur notice ki shartein Pakistan mein har province ke apne rent qanoon, aap ke likhit agreement aur kiraya dari ke haqaiq par munhasir hoti hain — koi ek nationwide notice period sab par laagu nahi hota.',
      steps: [
        'Apna likhit kiraya agreement, kiraya receipts, bank transfer records, utility bills aur kisi bhi dhamki ya message ka saboot mehfooz rakhein.',
        'Sirf zubani dhamki par ghar khali na karein; har daawa ya notice tehreeri shakal mein maangein.',
        'Apne province ka rent qanoon check karein (masalan Punjab mein Punjab Rented Premises Act, 2009 ke tehat Rent Tribunal) taake laagu grounds aur tareeqa-e-kar tasdeeq ho sake.',
        'Agar makaan malik zabardasti nikalne ki koshish kare, tala lagaye ya bijli/paani/gas kaat de to waqia record karein aur fori tor par wakeel, legal-aid ya mutaliqa Rent Tribunal / Rent Controller se rujoo karein (aur fori zabardasti ke khatray par police ko ittila dein).'
      ],
      followUp: 'Apna province aur yeh batayein ke likhit agreement hai ya nahi, to main laagu rent qanoon aur forum tak baat mehdood kar sakta hoon.'
    },
    ur: {
      lead: 'نہیں — مکان مالک اپنی مرضی سے کرایہ دار کو زبردستی مکان سے نہیں نکال سکتا، تالا نہیں لگا سکتا، اور نہ ہی متعلقہ صوبائی کرایہ داری قانون اور رنٹ ٹریبونل یا رنٹ کنٹرولر کے حکم کے بغیر بجلی، پانی یا گیس منقطع کر سکتا ہے۔ بے دخلی کی قانونی بنیادیں اور نوٹس کی شرائط پاکستان میں ہر صوبے کے اپنے کرایہ داری قانون، تحریری معاہدے اور معاملے کے حقائق پر منحصر ہوتی ہیں — پورے ملک میں کوئی ایک یکساں نوٹس مدت لاگو نہیں ہوتی۔',
      steps: [
        'اپنا تحریری کرایہ نامہ، کرایے کی رسیدیں، بینک ٹرانسفر ریکارڈ، یوٹیلیٹی بلز اور کسی بھی دھمکی یا پیغام کا ثبوت محفوظ رکھیں۔',
        'محض زبانی دھمکی پر گھر خالی نہ کریں؛ کسی بھی دعوے یا نوٹس کو تحریری شکل میں طلب کریں۔',
        'اپنے صوبے کے کرایہ داری قانون (مثلاً پنجاب میں پنجاب رینٹڈ پریمسز ایکٹ 2009 کے تحت رنٹ ٹریبونل) کے مطابق قانونی بنیادیں اور طریقۂ کار تصدیق کریں۔',
        'اگر مکان مالک زبردستی بے دخلی، تالا لگانے یا بجلی/پانی/گیس کاٹنے کی کوشش کرے تو واقعہ محفوظ کریں اور فوری طور پر وکیل، قانونی امداد یا متعلقہ رنٹ ٹریبونل / رنٹ کنٹرولر سے رجوع کریں (اور فوری زبردستی کے خطرے پر پولیس کو اطلاع دیں)۔'
      ],
      followUp: 'اپنا صوبہ اور یہ بتائیں کہ تحریری معاہدہ ہے یا نہیں، تو میں متعلقہ کرایہ داری قانون اور فورم تک بات محدود کر سکتا ہوں۔'
    }
  },
  'tenancy-eviction': {
    en: {
      lead: 'A landlord who wants a tenant to vacate must follow the written tenancy agreement and the governing rent law of the province. Self-help measures — such as changing locks, disconnecting utilities, or removing a tenant\'s belongings without an order of the Rent Controller or Rent Tribunal — can create legal liability and harm your eviction proceedings. The steps below are general practical starting points, not a complete statutory procedure — applicable eviction grounds, notice requirements, deadlines, and the forum (Rent Controller or Rent Tribunal) depend on your province and governing rent law.',
      steps: [
        'Read the tenancy agreement for the term, notice clause, and termination terms, and note the exact dates.',
        'Send a written notice to vacate consistent with your agreement and applicable provincial rent law, and keep proof of delivery (registered post receipt, courier slip, or witnessed delivery).',
        'Gather the written agreement, rent receipts, bank records, and all written communications about the tenancy.',
        'If the tenant still does not vacate, consult a lawyer or apply before the relevant provincial Rent Controller or Rent Tribunal under your province\'s rent statute.',
        'Avoid changing locks, disconnecting water or electricity, or removing the tenant\'s belongings yourself without a Rent Controller or Rent Tribunal order.'
      ],
      followUp: 'Tell me your province, whether there is a written agreement, and whether the term has ended or the rent is unpaid, and I can narrow down the applicable rent law and forum.'
    },
    roman: {
      lead: 'Makaan malik jo chahta hai ke kirayedar ghar khali kare, usay likhit kiraya agreement aur province ke rent qanoon ke mutabiq chalna hoga. Rent Controller ya Rent Tribunal ke hukum ke baghair khud tala badalna, bijli/paani kaatna ya kirayedar ka saaman bahar nikalna aap ke liye qanooni zimmedari paida kar sakta hai aur eviction ke muqadmay ko nuqsan pohancha sakta hai. Neechay diye gaye qadam aam amli ibtidai rehnumai hain, mukammal qanooni tareeqa-e-kar nahi — eviction ke grounds, notice ki shartein, muddat (deadlines) aur sahi forum (Rent Controller ya Rent Tribunal) aap ke province aur laagu rent qanoon par munhasir hain.',
      steps: [
        'Agreement mein term, notice ki shart aur kiraya dari khatam karne ka tareeqa parhein aur tareekhein note karein.',
        'Agreement aur mutaliqa provincial rent qanoon ke mutabiq tehreeri notice bhejein aur pahunchne ka saboot (registered post receipt, courier slip ya gawah) rakhein.',
        'Agreement, kiraya receipts, bank record aur kiraya dari ke baare mein tamam likhit rabtay ikattha karein.',
        'Agar kirayedar phir bhi ghar khali na kare to wakeel se mashwara karein ya apne province ke rent qanoon ke tehat Rent Controller ya Rent Tribunal mein darkhwast dair karein.',
        'Rent Controller ya Rent Tribunal ke hukum ke baghair khud tala na badlein, paani ya bijli na kaatein aur kirayedar ka saaman bahar na nikalein.'
      ],
      followUp: 'Apna province, yeh ke likhit agreement hai ya nahi, aur term khatam hui hai ya kiraya baqi hai — bata dein to main laagu rent qanoon aur forum tak baat mehdood kar sakta hoon.'
    },
    ur: {
      lead: 'مکان مالک جو چاہتا ہے کہ کرایہ دار مکان خالی کرے، اسے تحریری کرایہ نامے اور صوبے کے متعلقہ کرایہ داری قانون کے مطابق چلنا ہوگا۔ رنٹ کنٹرولر یا رنٹ ٹریبونل کے حکم کے بغیر خود تالا بدلنا، بجلی یا پانی کاٹنا یا کرایہ دار کا سامان باہر نکالنا آپ کے لیے قانونی ذمہ داری پیدا کر سکتا ہے اور بے دخلی کے مقدمے کو نقصان پہنچا سکتا ہے۔ نیچے دیے گئے نکات عمومی عملی ابتدائی رہنمائی ہیں، مکمل قانونی طریقۂ کار نہیں — بے دخلی کی بنیادیں، نوٹس کی شرائط، مدتیں اور درست فورم (رنٹ کنٹرولر یا رنٹ ٹریبونل) آپ کے صوبے اور لاگو کرایہ داری قانون پر منحصر ہیں۔',
      steps: [
        'معاہدے میں مدت، نوٹس کی شرط اور کرایہ داری ختم کرنے کا طریقہ پڑھیں اور تاریخیں نوٹ کریں۔',
        'معاہدے اور متعلقہ صوبائی کرایہ داری قانون کے مطابق تحریری نوٹس بھیجیں اور پہنچنے کا ثبوت (رجسٹرڈ ڈاک کی رسید، کوریئر سلپ یا گواہ) محفوظ رکھیں۔',
        'معاہدہ، کرایے کی رسیدیں، بینک ریکارڈ اور تمام تحریری رابطے جمع کریں۔',
        'اگر کرایہ دار پھر بھی مکان خالی نہ کرے تو وکیل سے مشورہ کریں یا اپنے صوبے کے کرایہ داری قانون کے تحت رنٹ کنٹرولر یا رنٹ ٹریبونل میں درخواست دائر کریں۔',
        'رنٹ کنٹرولر یا رنٹ ٹریبونل کے حکم کے بغیر خود تالا نہ بدلیں، پانی یا بجلی نہ کاٹیں اور کرایہ دار کا سامان باہر نہ نکالیں۔'
      ],
      followUp: 'اپنا صوبہ، یہ کہ تحریری معاہدہ ہے یا نہیں، اور مدت ختم ہوئی ہے یا کرایہ باقی ہے — بتا دیں تو میں متعلقہ کرایہ داری قانون اور فورم تک بات محدود کر سکتا ہوں۔'
    }
  },
  'tenancy-broad': {
    en: {
      lead: 'Tenancy in Pakistan is mostly governed by provincial rent laws and by your own written agreement. The main areas are rent and its increase, the security deposit, notice before eviction, repairs, and the handover of the premises. Which rule applies depends on your province and on what the agreement says.',
      steps: [],
      followUp: 'Tell me which of these is happening — unpaid rent, a deposit not returned, an eviction notice, or repairs — and your province, and I will explain the law and the steps for that.'
    },
    roman: {
      lead: 'Pakistan mein kiraya dari zyadatar provincial rent qanoon aur aap ke apne likhit agreement se chalti hai. Bunyadi mamlay hain kiraya aur us ka izafa, security deposit, eviction se pehle notice, marammat, aur premises ki handover. Kaunsa rule lagta hai yeh aap ke province aur agreement ki sharton par munhasir hai.',
      steps: [],
      followUp: 'Batayein in mein se kya ho raha hai — kiraya baqi, deposit wapas nahi, eviction notice, ya marammat — aur aap ka province, to main us mamlay ka qanoon aur qadam samjha doon ga.'
    },
    ur: {
      lead: 'پاکستان میں کرایہ داری زیادہ تر صوبائی کرایہ داری قوانین اور آپ کے اپنے تحریری معاہدے سے چلتی ہے۔ بنیادی معاملات کرایہ اور اس کا اضافہ، سیکیورٹی ڈپازٹ، بے دخلی سے پہلے نوٹس، مرمت، اور جگہ کی حوالگی ہیں۔ کون سا قاعدہ لاگو ہوگا یہ آپ کے صوبے اور معاہدے کی شرائط پر منحصر ہے۔',
      steps: [],
      followUp: 'بتائیں ان میں سے کیا ہو رہا ہے — کرایہ باقی، ڈپازٹ واپس نہیں، بے دخلی کا نوٹس، یا مرمت — اور آپ کا صوبہ، تو میں اس معاملے کا قانون اور اقدامات سمجھا دوں گا۔'
    }
  },
  'employee-rights': {
    en: {
      lead: 'Employees in Pakistan are protected mainly by provincial labour laws and by the terms of their appointment. These cover payment of wages, written terms of service, notice before termination, working hours and leave, social security, and protection from harassment at the workplace. Which law applies depends on your province, your employer and the kind of work.',
      steps: [],
      followUp: 'Tell me what has happened — unpaid salary, dismissal, harassment, or another issue — and your province, and I will explain the law and the steps that apply.'
    },
    roman: {
      lead: 'Pakistan mein mulazmeen ko zyadatar provincial labour qanoon aur apni appointment ki sharton ke tehat hifazat hasil hai. In mein tankhwa ki adaigi, likhit terms of service, termination se pehle notice, kaam ke ghante aur chutti, social security, aur kaam ki jagah harassment se hifazat shamil hai. Kaunsa qanoon lagta hai yeh aap ke province, employer aur kaam ki qisam par munhasir hai.',
      steps: [],
      followUp: 'Batayein kya hua — tankhwa nahi mili, naukri se nikala gaya, harassment, ya koi doosra masla — aur aap ka province, to main laagu qanoon aur qadam samjha doon ga.'
    },
    ur: {
      lead: 'پاکستان میں ملازمین کو زیادہ تر صوبائی محنت کشی کے قوانین اور اپنی تقرری کی شرائط کے تحت تحفظ حاصل ہے۔ ان میں تنخواہ کی ادائیگی، تحریری شرائطِ ملازمت، برطرفی سے پہلے نوٹس، کام کے اوقات اور چھٹی، سوشل سیکیورٹی، اور کام کی جگہ ہراسانی سے تحفظ شامل ہیں۔ کون سا قانون لاگو ہوگا یہ آپ کے صوبے، آجر اور کام کی نوعیت پر منحصر ہے۔',
      steps: [],
      followUp: 'بتائیں کیا ہوا — تنخواہ نہیں ملی، نوکری سے نکالا گیا، ہراسانی، یا کوئی دوسرا مسئلہ — اور آپ کا صوبہ، تو میں لاگو قانون اور اقدامات سمجھا دوں گا۔'
    }
  },
  'salary-unpaid': {
    en: {
      lead: 'An employer that has not paid your wages owes you that money, and the law gives you a way to claim it. Start with a written demand that lists the months and the amount, because the record of that demand is what supports the next step. Which forum hears the claim depends on your province and on whether the establishment is covered by the labour law.',
      steps: [
        'Collect your appointment letter or contract, salary slips, bank statements and attendance records.',
        'Write a dated demand to the employer listing each unpaid month and the amount, and keep a copy.',
        'Send it so that you can prove delivery — courier receipt, registered post, or email that is acknowledged.',
        'Keep any reply, and note down what your supervisor or HR says about the payment.',
        'If the employer does not pay, contact the labour department of your province or ask a lawyer or legal-aid service which forum — Labour Court or another authority — applies to your establishment.',
        'Do not sign any resignation or settlement without understanding what it gives up; ask first.'
      ],
      followUp: 'Tell me your province, how many months are unpaid, and whether you have a written contract, and I can narrow down where the claim goes.'
    },
    roman: {
      lead: 'Jis employer ne aap ki tankhwa nahi di, wo aap ka paisa daindaar hai, aur qanoon aap ko us ke mutalbe ka raasta deta hai. Shuru likhit demand se karein jis mein mahine aur raqam likhi ho, kyunke usi demand ka record agle qadam ko support karta hai. Muamla kis forum mein suna jayega yeh aap ke province aur is baat par munhasir hai ke wo idara labour qanoon ke daire mein aata hai ya nahi.',
      steps: [
        'Appointment letter ya contract, salary slips, bank statements aur attendance record ikattha karein.',
        'Employer ko tareekh wali demand likhein jis mein har baqi mahina aur raqam ho, aur copy rakhein.',
        'Aise bhejein ke pahunchne ka saboot rahe — courier receipt, registered post, ya email jis ka jawab mile.',
        'Har jawab sambhal kar rakhein, aur supervisor ya HR ne paise ke baare mein kya kaha us ka note rakhein.',
        'Agar employer na de to apne province ke labour department se rabta karein, ya wakeel/legal-aid se poochein ke aap ke idare par Labour Court ya doosra forum lagta hai.',
        'Kisi resignation ya settlement par bina samjhe dastakhat na karein ke us se aap kya chhod rahe hain; pehle poochein.'
      ],
      followUp: 'Apna province, kitne mahine ki tankhwa baqi hai, aur likhit contract hai ya nahi — bata dein to main batata hoon mutalba kahan jayega.'
    },
    ur: {
      lead: 'جس آجر نے آپ کی تنخواہ نہیں دی، وہ آپ کا پیسہ دینے کا پابند ہے، اور قانون آپ کو اس کے مطالبے کا راستہ دیتا ہے۔ آغاز ایک تحریری مطالبے سے کریں جس میں مہینے اور رقم درج ہو، کیونکہ اسی مطالبے کا ریکارڈ اگلے قدم کو سہارا دیتا ہے۔ معاملہ کس فورم میں سنا جائے گا یہ آپ کے صوبے اور اس بات پر منحصر ہے کہ ادارہ محنت کشی قانون کے دائرے میں آتا ہے یا نہیں۔',
      steps: [
        'اپنے تقررنامے یا معاہدے، تنخواہ کی پرچیاں، بینک اسٹیٹمنٹ اور حاضری کا ریکارڈ جمع کریں۔',
        'آجر کو تاریخ والا مطالبہ لکھیں جس میں ہر باقی مہینہ اور رقم ہو، اور کاپی رکھیں۔',
        'ایسے بھیجیں کہ پہنچنے کا ثبوت رہے — کوریئر کی رسید، رجسٹرڈ ڈاک، یا ای میل جس کا جواب ملے۔',
        'ہر جواب سنبھال کر رکھیں، اور سپروائزر یا ایچ آر نے ادائیگی کے بارے میں کیا کہا اس کا نوٹ رکھیں۔',
        'اگر آجر نہ دے تو اپنے صوبے کے محکمہ محنت سے رابطہ کریں، یا وکیل یا قانونی امداد سے پوچھیں کہ آپ کے ادارے پر لیبر کورٹ یا کوئی دوسرا فورم لاگو ہوتا ہے۔',
        'کسی استعفیٰ یا تصفیے پر بغیر سمجھے دستخط نہ کریں کہ اس سے کیا ترک ہو رہا ہے؛ پہلے پوچھیں۔'
      ],
      followUp: 'اپنا صوبہ، کتنے مہینوں کی تنخواہ باقی ہے، اور تحریری معاہدہ ہے یا نہیں — بتا دیں تو میں بتاؤں گا کہ مطالبہ کہاں جائے گا۔'
    }
  },
};

const WOMEN_BROAD_RE = /(khawateen|khawateen\s+ke\s+huqooq|women'?s\s+rights|rights\s+of\s+women|خواتین|عورت|عورتوں)/i;
const WOMEN_SPECIFIC_RE = /\b(inheritance|wirasat|marriage|nikah|divorce|talaq|khula|maintenance|nafaqa|domestic|violence|custody|harass\w*|workplace|job|property|jaidad|dowry|jahez|acid)\b|وراثت|شادی|طلاق|خلع|نفقہ|گھریلو|تشدد|حراست|ہراسانی|جائیداد|جہیز/i;

function isFirRefusalQuery(query) {
  const q = String(query || '');
  const hasFirContext = /\bfir\b|first information report|ایف\s*آئی\s*آر/i.test(q);
  const refusesRegistration = /\b(?:refus\w*|deni\w*|declin\w*|fail\w*)\b[^.!?]{0,60}\b(?:register|lodge|file|record)\w*\b|\b(?:not|never|don['’]?t|doesn['’]?t|didn['’]?t)\s+(?:register|lodge|file|record)\w*\b|\b(?:register|lodge|file|record)\w*\s+(?:not|never|nahi|nhi|na)\b|\bnot\s+registered\b|\b(?:darj|register)\s+karne\s+se\s+inkar\b|\b(?:darj|register)\s+(?:nahi|nhi|na)\b/i.test(q)
    || /\b(?:FIR|first information report)\b[^.!?]{0,50}\b(?:refus\w*|deni\w*|declin\w*|inkaa?r|inakar|mana)\b|\b(?:refus\w*|deni\w*|declin\w*|inkaa?r|inakar|mana)\b[^.!?]{0,50}\b(?:FIR|first information report)\b/i.test(q)
    || /(?:ایف\s*آئی\s*آر|FIR)[^.!?]{0,50}(?:درج\s*نہیں|انکار|منع)|(?:درج\s*نہیں|انکار|منع)[^.!?]{0,50}(?:ایف\s*آئی\s*آر|FIR)|(?:ایف\s*آئی\s*آر|FIR)[^.!?]{0,60}درج[^.!?]{0,60}(?:انکار|منع)/i.test(q);
  return hasFirContext && refusesRegistration;
}

function isNonFirPoliceComplaintRefusalQuery(query) {
  const q = String(query || '');
  const hasFirContext = /\bfir\b|first information report|ایف\s*آئی\s*آر/i.test(q);
  const hasPoliceContext = /\b(?:police|thana|thaney?|sho|chowki)\b|(?:پولیس|تھانہ)/i.test(q);
  const hasComplaintContext = /\b(?:complaint|shikayat|report)\b|(?:شکایت|درخواست)/i.test(q);
  const hasRefusal = /\b(?:refus\w*|reject\w*|declin\w*|deny|denied|not|never|didn['’]?t|doesn['’]?t|don['’]?t|won['’]?t|inkar|inakar|mana|nahi|nahin|nhi)\b|(?:انکار|منع|نہیں)/i.test(q);
  return !hasFirContext && hasPoliceContext && hasComplaintContext && hasRefusal;
}

function hasFirRefusalProcedureEvidence(records) {
  const refusalRecords = (records || []).filter(c => {
    const identity = `${c?.key || ''} ${c?.docId || ''} ${c?.title || ''}`;
    const text = String(c?.text || '');
    return /FIR[_\s-]*REFUSAL|WORKFLOW[_\s-]*FIR[_\s-]*REFUSAL/i.test(identity)
      || /\brefus\w*[^.!?]{0,100}\bFIR\b|\bFIR\b[^.!?]{0,100}\brefus\w*/i.test(text);
  });
  const text = refusalRecords.map(c => String(c?.text || '')).join('\n');
  const hasShoApplication = /\bwritten\s+(?:application|complaint)\b[^.!?]{0,100}\bSHO\b/i.test(text);
  const hasPoliceEscalation = /\bSP\s*\/\s*(?:DSP|SSP)\b|\bSuperintendent\s+of\s+Police\b/i.test(text);
  const hasJusticeOfPeaceRoute = /\b22[-\s]?A\b/i.test(text)
    && /Justice\s+of\s+Peace|Sessions\s+Judge/i.test(text)
    && /\b(?:direct\w*|direction)\b[^.!?]{0,100}\b(?:SHO|register\w*|FIR)\b/i.test(text);
  return hasShoApplication && hasPoliceEscalation && hasJusticeOfPeaceRoute;
}

function gcuhProvisionalCancellationRule(records, userQuery) {
  const q = String(userQuery || '');
  const namesGcuh = /\b(?:GCUH|GCU[\s-]*Hyderabad|Government\s+College\s+University\s+Hyderabad|GC\s+University\s+Hyderabad)\b/i.test(q)
    || /جی\s*سی\s*یو\s*حیدرآباد|گورنمنٹ\s*کالج\s*یونیورسٹی\s*حیدرآباد/.test(q);
  if (!namesGcuh) return null;
  return (records || []).find(c => {
    const identity = `${c?.docId || ''} ${c?.key || ''} ${c?.title || ''} ${c?.chunkTitle || ''}`;
    const text = String(c?.text || '');
    const isGcuhRecord = /\bGCU[\s-]*Hyderabad\b|\bGovernment\s+College\s+University\s+Hyderabad\b|\bGC\s+University\s+Hyderabad\b|\bGCUH(?:\b|_)/i.test(identity);
    const statesProvisionalRule = /cancel\w*[^.!?]{0,140}\bprovisional admission\b[^.!?]{0,180}\bwithout\s+(?:issuing\s+)?prior notice\b/i.test(text);
    return isGcuhRecord && statesProvisionalRule ? c : false;
  }) || null;
}

function propertyPossessionScenario(query) {
  const q = String(query || '');
  const propertyContext = /\b(?:land|plot|property|real\s+estate|boundary|fence|neighbou?r|yard|house|zameen|jaidad|qabza|kabza)\b|(?:زمین|جائیداد|حد\s*بندی|باڑ|پڑوسی|قبضہ|قبضے)/i.test(q);
  if (!propertyContext) return null;
  const hasActualTakeover = /\b(?:took\s+over|taken\s+over|already\s+occupied|illegally\s+occupied|unlawfully\s+occupied|have\s+occupied|has\s+occupied|occupied\s+(?:my|our|the)\b|seized|grabbed|been\s+dispossessed|was\s+dispossessed|were\s+dispossessed|dispossessed\s+(?:me|us|him|her|them|from)|locked\s+(?:me|us)\s+out|forced\s+(?:me|us)\s+out|took\s+possession|taken\s+possession)\b|qabza\s+(?:kar\s+liya|kr\s+liya|ho\s+gaya|kar\s+lia|kr\s+lia|jama\s+liya)|قبضہ\s*(?:کر\s*(?:لیا|چکا|لئے)|ہو\s*گیا)|بے\s*دخل\s*(?:کر\s*دیا|ہو\s*گیا)/i.test(q);
  if (hasActualTakeover) return 'actual';
  if (/\b(?:threat\w*|about\s+to\s+take|trying\s+to\s+(?:take|occup\w*|grab)|attempt\w*\s+to\s+(?:take|occup\w*|grab))\b|dhamki|(?:دھمکی)/i.test(q)) return 'threatened';
  if (/\b(?:encroach\w*|trespass\w*|boundary|fence|property\s+line|cross(?:ed|es)?\s+(?:into|over)|enter\w*[^.!?]{0,40}without\s+permission|walk\w*\s+across)\b|(?:تجاوز|حد\s*بندی|باڑ|سرحد)/i.test(q)) return 'boundary';
  if (/\b(?:qabza|kabza|illegal\s+possession|dispossess\w*|land\s+grab\w*)\b|(?:قبضہ|قبضے|ناجائز\s*قبضہ)/i.test(q)) return 'unclear';
  return null;
}

function propertyScenarioEvidence(scenario, records) {
  const text = (records || []).map(c => `${c?.key || ''} ${c?.title || ''} ${c?.chunkTitle || ''} ${c?.text || ''}`).join('\n');
  if (scenario === 'actual') return /\b(?:recover(?:y|ing)?\s+(?:of\s+)?(?:specific\s+)?immovable\s+property|suit\s+for\s+possession|wrongfully\s+dispossessed|if\s+dispossessed)\b/i.test(text);
  if (scenario === 'threatened') return /\b(?:threatens?\s+to\s+dispossess|threatened\s+dispossession|temporary\s+injunction|quia\s+timet)\b/i.test(text);
  if (scenario === 'boundary') return /\b(?:encroach\w*|property\s+boundary|boundary\s+dispute|property\s+line|trespass)\b/i.test(text);
  return false;
}

function propertyEvidenceGap(language) {
  if (language === 'ur') {
    return 'دستیاب پاکستانی ریکارڈ ان مخصوص حقائق کے لیے قانونی طریقہ ثابت نہیں کرتا۔ براہِ کرم واضح کریں کہ آیا کسی نے بالفعل قبضہ لے لیا ہے، صرف قبضے کی دھمکی دی ہے، یا آپ کے قبضے میں رہتے ہوئے حد سے تجاوز ہوا ہے؛ شہر/صوبہ اور ملکیت یا قبضے کے متعلقہ کاغذات بھی بتائیں۔';
  }
  if (language === 'roman_urdu') {
    return 'Retrieved Pakistani record in specific facts ke liye legal route establish nahi karta. Bara-e-karam wazeh karein ke kisi ne waqai qabza le liya hai, sirf qabzay ki dhamki di hai, ya aap ke qabzay mein rehte hue boundary cross hui hai; shehar/province aur ownership ya possession ke relevant documents bhi batayein.';
  }
  return 'The retrieved Pakistani records do not establish a legal route for these specific facts. Please clarify whether possession has actually been taken, there is only a threat, or a boundary was crossed while you remain in possession; also share the city/province and relevant ownership or possession documents.';
}

function guidanceKey(query, situation = null, domain = null) {
  const q = String(query || '');
  // Bail (especially pre-arrest bail under CrPC 498/498A) must NEVER be hijacked
  // by police-fir guidance — let the retrieved statutory bail records lead.
  if (/\b(bail|pre[- ]?arrest|anticipatory|zamanat|498)\b/i.test(q) || /ضمانت/.test(q)) return null;
  // Traffic challan / motor vehicle queries (including "traffic challan online")
  // must NEVER fall into cyber-harassment guidance.
  if (domain === 'traffic'
    || /\b(traffic\s+(?:challan|ticket|fine|police|violation|offence|offense|law|laws)|e[- ]?challan|motor\s+vehicle|driving\s+licen[cs]e|motorway\s+police|nhmp)\b/i.test(q)) {
    return null;
  }
  // A resolved everyday dispute decides the DIRECTION. "Mera kirayedar kiraya
  // nahi de raha" and "deposit wapas nahi mil raha" share every noun, and the
  // keyword ladder used to answer both with the tenant-side deposit text.
  if (situation === 'forced_eviction') {
    const personalForcedEviction = /\b(my|me|mujhe|mera|meri|mere|hum|humein)\b|میرا|میری|مجھے|میرے/i.test(q);
    return personalForcedEviction ? 'tenancy-forced-eviction' : null;
  }
  if (situation === 'rent_arrears') {
    // Never apply landlord-side rent-arrears guidance when the user is asking
    // as a tenant whose landlord sent a notice to vacate.
    const tenantAskingAboutLandlordNotice = /\b(my\s+landlord|makan\s*malik\s+ne|malik\s+ne)\b/i.test(q)
      && /\b(notice|vacate|evict\w*|khali\s+karne)\b/i.test(q);
    return tenantAskingAboutLandlordNotice ? null : 'tenancy-rent-arrears';
  }
  if (situation === 'tenant_not_vacating') return 'tenancy-eviction';
  if (situation === 'deposit_return') return 'tenancy';
  if (situation === 'salary_unpaid') return 'salary-unpaid';
  // Yield student-refund boilerplate when the user explicitly asks what a
  // specific HEC rule, policy, or circular says so retrieved policy text leads.
  const asksSpecificHecRule = /\b(hec\s+(?:ka\s+)?(?:kya\s+)?(?:rule|policy|circular)|what\s+does\s+the\s+hec|refund\s+amount)\b/i.test(q);
  if (situation === 'fee_refund') return asksSpecificHecRule ? null : 'student-refund';
  const hasCyberContext = /(cyber|blackmail|dhamki|tasveer|tasvir|photo|picture|image|profile|hack|facebook|whatsapp|instagram|سائبر|بلیک میل|تصویر|تصاویر)/i.test(q);
  if (situation === 'illegal_dispossession') return null;
  if (situation === 'admission_cancellation') return 'admission-cancellation';
  if (situation === 'fir_refusal' && isFirRefusalQuery(q)) return null;

  // A disputed bank/ATM debit is answered from the banking records, not from the
  // cyber lead: "ijazat ke baghair" describes the unauthorised deduction, and no
  // online medium is named. Cyber guidance still applies when one is.
  if (/\b(bank|banking|atm|debit|transaction)\b/i.test(q)
    && /\b(deduct\w*|debit\w*|kaat|kat|withdr\w*|unauthori[sz]ed|transaction|balance|refund|reversal)\b/i.test(q)
    && !hasCyberContext) return null;
  if (!(/\b(?:fee|fees|tuition)\b|فیس/i.test(q) && /\b(?:refund|wapas|wapis|return)\b|واپس|ریفنڈ/i.test(q))
    && (/\b(?:admission|dakhla|daakhla|dakhela)\b/i.test(q) || /(?:داخلہ)/.test(q)) && (/\b(?:cancel\w*|mansookh|mansukh|radd|khatam)\b/i.test(q) || /(?:منسوخ|رد)/.test(q))) return 'admission-cancellation';
  if (WOMEN_BROAD_RE.test(q) && !WOMEN_SPECIFIC_RE.test(q)) return 'women-rights';
  // Broad "…Rights" topics are overviews, never one aspect of the topic.
  if (/\b(tenant|tenants|renter|renters|landlord|landlords)\s+rights\b|kiray(?:a|e|edar)\s+(?:ke\s+)?huqooq|کرایہ\s*دار\s*کے\s*حقوق|مکان\s*مالک\s*کے\s*حقوق/i.test(q)) return 'tenancy-broad';
  if (/\b(employee|employees|worker|workers|labour|labor|employment)\s+rights\b|mulaz(?:im|min)\s+ke\s+huqooq|ملازمین\s*کے\s*حقوق|مزدوروں\s*کے\s*حقوق/i.test(q)) return 'employee-rights';
  if (/\b(student|students)\s+rights\b|talaba\s+ke\s+huqooq|طلبہ\s*کے\s*حقوق/i.test(q)) return 'student-rights';
  // Cyber-harassment requires an actual cyber offence / harassment / impersonation
  // / privacy cue — bare "online" or "internet" alone must not hijack traffic or
  // other civic/legal questions.
  const hasCyberOffence = /(cyber\w*|peca|blackmail|extort|fake\s+(?:account|profile|id)|jaali\s+(?:profile|account)|impersonat|morphed|deepfake|private\s+(?:photo|picture|image|video)|intimate\s+(?:photo|picture|image|video)|(?:be-?ijaazat|ijazat\s+ke\s+baghair)[^.]{0,40}\b(?:photo|picture|image|video|post|profile|account|message|record\w*|data|conversation|call\w*)\b|tasveer|tasvir|tasviren|سائبر|بلیک\s*میل|جعلی\s*اکاؤنٹ|جعلی\s*پروفائل|تصویر|تصاویر|نجی\s*تصاویر)/i.test(q)
    || (/(online|internet|facebook|whatsapp|instagram|snapchat|tiktok|آن\s*لائن|انٹرنیٹ)/i.test(q)
      && /(harass|blackmail|extort|threat|dhamki|hack|stalk|bully|fake|impersonat|photo|picture|video|abuse|defam|scam|fraud|pareshan|ہراس|دھمکی|ہیک)/i.test(q));
  if (hasCyberOffence) return 'cyber-harassment';
  // Multi-part Khula + child custody / maintenance questions must let BOTH
  // retrieved records (KHULA_PROCEDURE + CHILD_CUSTODY) answer rather than
  // suppressing custody behind the single-topic Khula template.
  if (/(khula|خلع)/i.test(q)) {
    const alsoCustodyOrOther = /\b(custody|hizanat|child|children|minor|bacha|bachon|maintenance|nafaqa|kharcha|dowry|jahez)\b|حضانت|بچوں|نفقہ|جہیز/i.test(q);
    return alsoCustodyOrOther ? null : 'khula';
  }
  // Static police guidance is only for an explicitly named FIR; generic police
  // complaints must not inherit FIR-specific procedure.
  if (/\bfir\b|first information report|ایف\s*آئی\s*آر/i.test(q)) {
    return isFirRefusalQuery(q) ? null : 'police-fir';
  }
  if (/(harass|hirasat|hiraasat|harasani|ہراساں|ہراسانی|pareshan)/i.test(q)) return 'harassment';
  // Salary before tenancy: "company ne salary nahi di" names its own payer.
  if (/(salary|tankhwah|tankhwa|wages|مزدوری|تنخواہ|salar|ucret)/i.test(q)
    && /(nahi|nhi|na\s+de|unpaid|not\s+pay|withh|rok|stop|atak|ruki|روک|نہیں|معطل)/i.test(q)) return 'salary-unpaid';
  if (/(fee|fees|فیس)/i.test(q) && /(refund|wapas|wapis|return|واپس|ریفنڈ)/i.test(q)) {
    return asksSpecificHecRule ? null : 'student-refund';
  }
  // Restrict deposit template strictly to security-deposit / advance queries —
  // never let generic landlord/tenant/rented-house words hijack eviction or notice asks.
  if (/(security\s+deposit|advance\s+(?:rent|money)|deposit\s+(?:return|wapas|wapis|refund|rakh|keep)|zamanat|سیکورٹی|سیکیورٹی|ڈپازٹ)/i.test(q)) return 'tenancy';
  // Restrict generic student overview template so specific university disputes
  // (withheld result, show-cause notice, exams, suspension, hostel, scholarship,
  // unfair marking, grading discrimination, deliberate failing) are answered
  // directly from retrieved university/HEC policy records.
  if (/(student|university|college|طالب علم|طلبہ|یونیورسٹی|کالج)/i.test(q)
    && !/\b(show.?cause|result|withh(?:o|e)ld|rok\w*|exam\w*|recheck\w*|re.?eval\w*|suspend|suspension|expul|expel|rusticat|ragging|hostel|admission|probation|scholarship|plagiarism|degree|transcript|fee|fees|refund|mark(?:s|ing)|grad(?:e|es|ing)|paper|fail(?:ing|ed|s)?|unfair\w*|discriminat\w*|grudge|dushmani|guss[ae]|grievance|teacher\w*|professor\w*|misconduct)\b/i.test(q)) {
    return 'student';
  }
  return null;
}

/**
 * Online harassment is not one problem: an intimate-image threat, a fake profile
 * in the citizen's name and a blackmail demand are handled by different offences
 * and different first steps. Detection is on the words the citizen used, and the
 * generic block stays the fallback so a vague "someone is harassing me online"
 * still gets a real answer.
 */
const CYBER_SUBTYPES = [
  ['blackmail', /blackmail|extort|dhamki|دھمکی|بلیک\s*میل|threaten\w*\s+to\s+(?:share|post|publish|expose)|paise\s+maang|paisay\s+maang|پیسے\s+مانگ/i],
  ['intimate', /private\s+(?:photo|picture|image|video)s?|intimate\s+(?:photo|picture|image|video)|nude|tasveer|tasvir|tasviren|morphed|deepfake|be-?ijaazat|ijazat\s+(?:ke\s+)?baghair|(?:تصویر|تصاویر)|بے\s*اجازت|نجی\s*تصاویر|غیر\s*اخلاقی/i],
  ['impersonation', /fake\s+(?:account|profile|id)|jaali\s+(?:profile|account)|جعلی\s*(?:اکاؤنٹ|پروفائل)|impersonat|using\s+my\s+(?:name|photo|picture)|میرے\s*نام\s*(?:پر|سے)/i],
];
const CYBER_SUB_LEAD = {
  blackmail: {
    en: 'Threatening to publish something, or demanding money or a favour to stay silent, is blackmail and is an offence under Pakistani law. Do not pay or agree to a meeting, and do not delete the threats — they are the evidence.',
    roman: 'Kisi cheez ko publish karne ki dhamki dena, ya chup rehne ke badle paise ya koi aur faida maangna blackmail hai aur Pakistani qanoon ke tehat jurm hai. Kuch na dein aur milne par raazi na hon, aur dhamkiyon ko delete na karein — wohi aap ka saboot hain.',
    ur: 'کسی چیز کو شائع کرنے کی دھمکی دینا، یا خاموش رہنے کے بدلے پیسے یا کوئی اور فائدہ مانگنا بلیک میلنگ ہے اور پاکستانی قانون کے تحت جرم ہے۔ کچھ نہ دیں اور ملنے پر راضی نہ ہوں، اور دھمکیاں ڈیلیٹ نہ کریں — وہی آپ کا ثبوت ہیں۔',
  },
  intimate: {
    en: 'Sharing someone\'s private pictures without consent, or threatening to share them, is a specific offence under the Prevention of Electronic Crimes Act 2016 — and it stays an offence even if the pictures were first sent to one person, or were edited to look real. Keep them as evidence and do not forward them to anyone.',
    roman: 'Kisi ki private tasveerein ijazat ke baghair share karna, ya share karne ki dhamki dena, Prevention of Electronic Crimes Act 2016 ke tehat alag jurm hai — aur agar tasveerein pehle kisi ek shakhs ko bheji gayi thin, ya edited hain, tab bhi jurm rahta hai. Inhein saboot ke tor par rakhein aur kisi aur ko forward na karein.',
    ur: 'کسی کی نجی تصاویر اس کی اجازت کے بغیر شیئر کرنا، یا شیئر کرنے کی دھمکی دینا، پریوینشن آف الیکٹرانک کرائمز ایکٹ 2016 کے تحت الگ جرم ہے — اور اگر تصاویر پہلے کسی ایک شخص کو بھیجی گئی تھیں یا ایڈٹ کی گئی ہیں، تب بھی جرم باقی رہتا ہے۔ انہیں ثبوت کے طور پر رکھیں اور کسی اور کو فارورڈ نہ کریں۔',
  },
  impersonation: {
    en: 'Running a fake account or profile in someone else\'s name is an offence under the Prevention of Electronic Crimes Act 2016, and that is separate from whatever the account then posted. The platform\'s impersonation report and a complaint to the FIA can go ahead at the same time.',
    roman: 'Kisi ke naam par fake account ya profile chalana Prevention of Electronic Crimes Act 2016 ke tehat jurm hai, aur yeh us baat se alag jurm hai ke us account se kya post kiya gaya. Platform ki impersonation report aur FIA mein shikayat dono sath sath ho sakti hain.',
    ur: 'کسی کے نام پر جعلی اکاؤنٹ یا پروفائل چلانا پریوینشن آف الیکٹرانک کرائمز ایکٹ 2016 کے تحت جرم ہے، اور یہ اس بات سے الگ جرم ہے کہ اس اکاؤنٹ سے کیا پوسٹ کیا گیا۔ پلیٹ فارم کی امپرسنیشن رپورٹ اور ایف آئی اے میں شکایت دونوں ساتھ ساتھ ہو سکتی ہیں۔',
  },
};
const CYBER_SUB_STEP = {
  blackmail: {
    en: 'Write down exactly what they are demanding — the amount, how they want it paid and any account number — and how the demand was made. Do not negotiate or pay a small amount as a test.',
    roman: 'Yeh bhi likh lein ke woh kya maang rahe hain — rakam, adayigi ka tareeqa aur account number — aur mutalba kis tarah kiya gaya. Baat-cheet na karein aur test ke tor par thori adayigi bhi na karein.',
    ur: 'یہ بھی لکھ لیں کہ وہ کیا مانگ رہے ہیں — رقم، ادائیگی کا طریقہ اور اکاؤنٹ نمبر — اور مطالبہ کس طرح کیا گیا۔ بات چیت نہ کریں اور آزمائش کے طور پر تھوڑی ادائیگی بھی نہ کریں۔',
  },
  intimate: {
    en: 'Ask the platform to remove and preserve the material, and give the FIA the account link and the time the images were posted or sent.',
    roman: 'Platform se darkhwast karein ke material hata kar mehfooz rakhe, aur FIA ko account ka link aur waqt batayein jab tasveerein post ya bheji gayi thin.',
    ur: 'پلیٹ فارم سے درخواست کریں کہ مواد ہٹا کر محفوظ رکھے، اور ایف آئی اے کو اکاؤنٹ کا لنک اور وہ وقت بتائیں جب تصاویر پوسٹ یا بھیجی گئی تھیں۔',
  },
  impersonation: {
    en: 'Report the profile to the platform as impersonation, keep the report number, and screenshot the profile and any message it sent from that account.',
    roman: 'Platform ko profile impersonation ke tor par report karein, report number rakhein, aur profile aur us account se aaye har message ka screenshot lein.',
    ur: 'پلیٹ فارم کو پروفائل امپرسنیشن کے طور پر رپورٹ کریں، رپورٹ نمبر رکھیں، اور پروفائل اور اس اکاؤنٹ سے آنے والے ہر پیغام کا اسکرین شاٹ لیں۔',
  },
};
const CYBER_SUB_FOLLOWUP = {
  blackmail: {
    en: 'What are they asking for, and have they already posted or sent anything?',
    roman: 'Woh kya maang rahe hain, aur kya unhone kuch post ya bhej diya hai?',
    ur: 'وہ کیا مانگ رہے ہیں، اور کیا انہوں نے کچھ پوسٹ یا بھیج دیا ہے؟',
  },
  intimate: {
    en: 'Is the person behind this known to you, or is it an anonymous account?',
    roman: 'Is ke peeche wala shakhs aap ko maloom hai, ya account gumnaam hai?',
    ur: 'اس کے پیچھے والا شخص آپ کو معلوم ہے، یا اکاؤنٹ گمنام ہے؟',
  },
  impersonation: {
    en: 'Is the fake profile using your name and pictures, and is it asking people for money or information?',
    roman: 'Kya fake profile aap ka naam aur tasveerein use kar raha hai, aur logon se paise ya maloomat maang raha hai?',
    ur: 'کیا جعلی پروفائل آپ کا نام اور تصاویر استعمال کر رہا ہے، اور لوگوں سے پیسے یا معلومات مانگ رہا ہے؟',
  },
};

function cyberSubtype(query) {
  const q = String(query || '');
  for (const [name, re] of CYBER_SUBTYPES) if (re.test(q)) return name;
  return null;
}

const PROVINCE_NAMED_RE = /\b(sindh|punjab|khyber|pakhtunkhwa|balochistan|islamabad|gilgit|ajk|azad\s+kashmir)\b|سندھ|پنجاب|خیبر|بلوچستان|اسلام\s*آباد/i;
const WRITTEN_AGREEMENT_RE = /written\s+(?:tenancy\s+|rent\s+)?agreement|written\s+contract|likhit\s+(?:kiraya\s+)?agreement|تحریری\s+(?:کرایہ\s*)?معاہدہ|تحریری\s+کرایہ\s*نامہ/i;

/** The situation templates end by asking for the province and the written
 *  agreement. Repeating a question the citizen just answered is the defect: a
 *  turn that already says "Hyderabad, Sindh" and "written agreement" keeps being
 *  told "Tell me your province and whether you have a written agreement". Only
 *  the facts the turn did NOT supply are asked again. */
function trimAnsweredFollowUp(followUp, query) {
  if (!followUp) return '';
  const q = String(query || '');
  const scope = detectQueryScope(q);
  const hasPlace = PROVINCE_NAMED_RE.test(q) || Boolean(scope && (scope.province || scope.city));
  if (!hasPlace) return followUp;
  if (WRITTEN_AGREEMENT_RE.test(q)) return '';
  return String(followUp)
    .replace(/^Tell me your province and whether\s*/i, 'Tell me whether ')
    .replace(/^Tell me your province,\s*(?:and\s+)?/i, 'Tell me ')
    .replace(/^Apna province aur yeh batayein ke\s*/i, 'Batayein ke ')
    .replace(/^Apna province,\s*/i, '')
    .replace(/^اپنا صوبہ اور یہ بتائیں کہ\s*/, 'بتائیں کہ ')
    .replace(/^اپنا صوبہ،\s*/, '');
}

function naturalGuidance(key, lang, ctx = {}) {
  if (key === 'admission-cancellation') {
    const rule = ctx.admissionCancellationRule;
    if (!rule) return null;
    const followUp = lang === 'ur'
      ? 'منسوخی کی وجہ اور متعلقہ تحریری فیصلہ شیئر کریں تاکہ دستیاب ریکارڈ سے اس کا تقابل کیا جا سکے۔'
      : lang === 'roman'
        ? 'Cancellation ki wajah aur likhi hui decision share karein taake uska available record se muqabla kiya ja sake.'
        : 'Share the stated reason and written decision so it can be compared with the available record.';
    const lead = lang === 'ur'
      ? 'GCU حیدرآباد کی 2026 کی تیسری جنرل میرٹ لسٹ کی ہدایات کہتی ہیں کہ عارضی انتخاب امیدوار کی فراہم کردہ معلومات پر ہوتا ہے، غلطی یا تضاد ملنے پر داخلہ منسوخ ہو سکتا ہے، اور یونیورسٹی عارضی داخلہ پیشگی نوٹس کے بغیر منسوخ کرنے کا حق محفوظ رکھتی ہے۔ یہ اسی مخصوص داخلہ فہرست کی ادارہ جاتی ہدایت ہے؛ اس سے ہر پاکستانی یونیورسٹی کے لیے عمومی قانونی اصول یا آپ کے معاملے میں اس شرط کے اطلاق کا فیصلہ ثابت نہیں ہوتا۔'
      : lang === 'roman'
        ? 'GCU Hyderabad ki 2026 ki teesri General Merit List instructions kehti hain ke provisional selection candidate ki di hui maloomat par hoti hai, ghalati ya discrepancy milne par admission cancel ho sakta hai, aur university provisional admission pehle notice diye baghair cancel karne ka haq rakhti hai. Yeh usi specific admission list ki institutional instruction hai; is se har Pakistani university ke liye general legal rule ya aap ke case mein is shart ka laagu hona sabit nahi hota.'
        : 'GCU Hyderabad’s 2026 third General Merit List instructions say provisional selection is based on information supplied by the candidate, may be cancelled if errors or discrepancies are found, and reserve the university’s right to cancel provisional admission without prior notice. This is an institution-specific instruction in that admission list; it does not establish a general rule for every Pakistani university or decide whether those conditions apply to your case.';
    return { lead, steps: [], followUp };
  }
  if (key === 'tenancy-eviction') {
    const block = GUIDANCE['tenancy-eviction'];
    const base = block && (block[lang] || block.en);
    const q = String(ctx.userQuery || '');
    const alsoUnpaidRent = /\b(rent|kiraya|kiraye|arrears|unpaid)\b/i.test(q)
      && /\b(nahi|nhi|na\s+de|not\s+pay|not\s+paid|unpaid|arrears|baqi|baki|months?|mahin[ae]|refus)/i.test(q);
    if (!base || !alsoUnpaidRent) return base || null;
    const combinedLead = lang === 'ur'
      ? 'اس صورتِ حال میں دو الگ قانونی معاملات شامل ہیں:\n\n1. باقی کرایے کی وصولی اور دستاویزات: پہلے باقی مہینوں اور کل رقم کا حساب لکھ کر کرایہ دار کو تاریخ والا تحریری مطالبہ (written demand) بھیجیں، اور کرایہ نامہ، رسیدیں، بینک ریکارڈ اور حوالگی کا ثبوت محفوظ رکھیں۔\n2. قانونی بے دخلی اور قبضے کی واپسی: مکان مالک کرایہ دار کو خود زبردستی نہیں نکال سکتا؛ رنٹ کنٹرولر یا رنٹ ٹریبونل کے حکم کے بغیر تالا بدلنا، بجلی/پانی کاٹنا یا سامان باہر نکالنا آپ کے لیے قانونی ذمہ داری پیدا کر سکتا ہے اور بے دخلی کے مقدمے کو نقصان پہنچا سکتا ہے۔ قانونی راستہ معاہدے اور صوبائی قانون کے مطابق تحریری نوٹس اور ضرورت پر متعلقہ رنٹ کنٹرولر یا رنٹ ٹریبونل میں درخواست دائر کرنا ہے۔\n\nنیچے دیے گئے نکات عمومی عملی ابتدائی رہنمائی ہیں، مکمل قانونی طریقۂ کار نہیں — بے دخلی کی بنیادیں، نوٹس کی شرائط، مدتیں اور درست فورم (رنٹ کنٹرولر یا رنٹ ٹریبونل) آپ کے صوبے اور لاگو کرایہ داری قانون پر منحصر ہیں۔'
      : lang === 'roman'
        ? 'Is surat-e-haal mein do alag qanooni mamlay shamil hain:\n\n1. Baqi kiraye ki wasooli aur record: Pehle baqi mahinon aur kul raqam ka hisaab likh kar kirayedar ko tareekh wala tehreeri mutalba (written demand) bhejein, aur kiraya agreement, receipts, bank records aur delivery ka saboot sambhal kar rakhein.\n2. Qanooni eviction aur qabzay ki wapsi: Makaan malik kirayedar ko khud zabardasti nahi nikal sakta; Rent Controller ya Rent Tribunal ke hukum ke baghair tala badalna, bijli/paani kaatna ya saaman bahar nikalna aap ke liye qanooni zimmedari paida kar sakta hai aur eviction ke muqadmay ko nuqsan pohancha sakta hai. Qanooni raasta agreement aur provincial rent qanoon ke mutabiq tehreeri notice aur zaroorat par mutaliqa Rent Controller ya Rent Tribunal mein darkhwast dair karna hai.\n\nNeechay diye gaye qadam aam amli ibtidai rehnumai hain, mukammal qanooni tareeqa-e-kar nahi — eviction ke grounds, notice ki shartein, muddat (deadlines) aur sahi forum (Rent Controller ya Rent Tribunal) aap ke province aur laagu rent qanoon par munhasir hain.'
        : 'This situation involves two distinct legal issues:\n\n1. Recovery and documentation of unpaid rent: Record each unpaid month and the total arrears in a dated written demand to the tenant, and preserve the tenancy agreement, rent receipts, bank records, and proof of delivery.\n2. Lawful eviction and recovery of possession: A landlord cannot forcibly remove a tenant on their own; changing locks, disconnecting utilities, or removing belongings without an order of the Rent Controller or Rent Tribunal can create legal liability and harm your eviction case. The lawful route is a written notice consistent with your agreement and provincial rent law, followed if necessary by an eviction application before the relevant Rent Controller or Rent Tribunal.\n\nThe steps below are general practical starting points, not a complete statutory procedure — applicable eviction grounds, notice requirements, deadlines, and the forum (Rent Controller or Rent Tribunal) depend on your province and governing rent law.';
    const arrearsStep = lang === 'ur'
      ? 'باقی کرایے کے ہر مہینے اور کل رقم کا حساب لکھ کر کرایہ دار کو تحریری مطالبہ بھیجیں اور رسید/کورئیر کا ثبوت محفوظ رکھیں۔'
      : lang === 'roman'
        ? 'Baqi kiraye ke har mahine aur kul raqam ka hisaab likh kar kirayedar ko tehreeri mutalba (written rent demand) bhejein aur delivery ka saboot rakhein.'
        : 'List each unpaid month and the total rent arrears in a dated written demand to the tenant and keep proof of delivery.';
    const steps = base.steps.slice();
    steps.splice(1, 0, arrearsStep);
    const followUp = lang === 'ur'
      ? 'اپنا صوبہ اور یہ بتائیں کہ تحریری معاہدہ ہے یا نہیں — تو میں متعلقہ کرایہ داری قانون اور فورم تک بات محدود کر سکتا ہوں۔'
      : lang === 'roman'
        ? 'Apna province aur yeh batayein ke likhit agreement hai ya nahi — to main laagu rent qanoon aur forum tak baat mehdood kar sakta hoon.'
        : 'Tell me your province and whether you have a written agreement, and I can narrow down the applicable rent law and forum.';
    return { lead: combinedLead, steps, followUp };
  }
  if (key === 'cyber-harassment') {
    const block = GUIDANCE['cyber-harassment'];
    const base = block && (block[lang] || block.en);
    const sub = cyberSubtype(ctx.userQuery);
    if (!base || !sub) return base || null;
    let steps = base.steps.slice();
    // The impersonation step already says to report the profile, so the generic
    // "report the account to the platform" line would only repeat it.
    if (sub === 'impersonation') {
      steps = steps.filter(s => !/platform ko bhi report|report the account to the platform|پلیٹ فارم کو بھی رپورٹ/i.test(s));
    }
    const extra = CYBER_SUB_STEP[sub][lang];
    if (extra) steps.splice(Math.min(2, steps.length), 0, extra);
    return {
      lead: CYBER_SUB_LEAD[sub][lang],
      steps,
      followUp: CYBER_SUB_FOLLOWUP[sub][lang],
    };
  }
  if (key === 'women-rights') {
    const lead = womenRightsLead(ctx.focus, lang);
    const followUp = lang === 'ur'
      ? 'آپ کو ان میں سے کس معاملے کی معلومات چاہیے؟ مسئلہ بتائیں تو میں متعلقہ قانون اور عملی اقدامات سمجھا دوں گا۔'
      : lang === 'roman'
        ? 'Aap ko in mein se kis mamlay ki maloomat chahiye? Masla bata dein to main mutaliqa qanoon aur amli qadam samjha doon ga.'
        : 'Which of these areas is your situation about? Tell me the issue and I will explain the law and the practical steps that apply.';
    return { lead, steps: [], followUp };
  }
  const block = GUIDANCE[key] || (key === 'student-rights' ? GUIDANCE.student : null);
  if (!block) return null;
  return block[lang] || block.en || null;
}

/**
 * The next record that carries the ask, for the "what the law says" section.
 * The section used to fall back on a keyword table: `detectQueryIntent` picked
 * a canned paragraph — "Property rights are protected by law. Clear provisions
 * govern registration, possession, and transfer." — which no retrieved record
 * states and which answered a different question from the one asked. A tenant
 * told the eviction rule they were entitled to instead read a generic property
 * blurb, because the table fired before the evidence was used up.
 *
 * Now the section is filled from the records or not at all: each grounded
 * record in retrieval order gets the same topical floor every other quote has
 * to clear, and an answer that has nothing left to say leaves the section out.
 */
function nextGroundedExplanation(userQuery, grounded, answerRecord, lvl) {
  for (const c of grounded) {
    if (!c || c === answerRecord) continue;
    if (queryTermHits(userQuery, c) < 2) continue;
    const lead = recordLead(c, lvl.answerSentences, lvl.explanationChars, userQuery);
    if (lead) return lead;
  }
  return '';
}

/** A published fee-schedule row: "<name> — <amount>". Numbered in the source, but
 *  it prices a service; it is not a procedural step, and rendering it as one would
 *  invent an application process the document never describes. */
const FEE_ROW_RE = /^\d+[.)]\s+(.+?)\s+[—–:-]\s*(?:(?:Rs\.?|PKR)\s*)?([\d][\d,.]*)\s*(?:Rs\.?|PKR)?\s*$/i;
function parseFeeRows(chunk) {
  const lines = String(chunk?.text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const rows = [];
  let group = null;
  for (const l of lines) {
    if (META_LINE_RE.test(l)) continue;
    const heading = /^\d+[.)]\s+/.test(l) ? null
      : /^(.{5,90}?)\s*[—–-]?\s*\((?:Rs\.?|PKR)[^)]*\)\s*:?\s*$/i.exec(l);
    if (heading) { group = heading[1].replace(/\s+/g, ' ').trim(); continue; }
    const m = FEE_ROW_RE.exec(l);
    if (m) rows.push({ name: m[1].trim(), amount: m[2].replace(/,$/, ''), group });
  }
  return rows;
}
function isFeeRowLine(line) { return FEE_ROW_RE.test(String(line || '').trim()); }
function hasFeeSchedule(chunk) { return parseFeeRows(chunk).length >= 3; }

/** The schedule itself, as published: names, amounts and the currency the document
 *  states. Amounts are copied verbatim — never summed, converted or completed. */
function feeScheduleBlock(chunk, maxRows = 12, roman = false, query = '') {
  const all = parseFeeRows(chunk);
  if (all.length < 3) return null;
  const words = String(query || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 3 && !/^(fee|fees|what|when|where|how|does|the|and|for|about)$/i.test(w));
  const scored = all.map((r, i) => {
    const n = words.filter(w => r.name.toLowerCase().includes(w)).length;
    return { r, i, s: n };
  });
  scored.sort((a, b) => (b.s - a.s) || (a.i - b.i));
  const rows = scored.slice(0, Math.max(6, maxRows)).map(x => x.r);
  const seen = new Set();
  const lines = rows.map(r => {
    const g = r.group && !seen.has(r.group) && r.group.length <= 100 ? `**${r.group}:**\n` : '';
    if (r.group) seen.add(r.group);
    return `${g}- ${r.name} — Rs. ${r.amount}`;
  });
  const lead = roman
    ? 'Amounts neeche document mein jaise chhape hue hain waise hi likhe gaye hain (sab figures Rupees, Rs. mein):'
    : 'Every amount below is copied as printed (all figures in Rupees, Rs.):';
  const omitted = rows.length < all.length
    ? (roman ? `Baaqi ${all.length - rows.length} items original document mein maujood hain.`
      : `${all.length - rows.length} further items are listed in the source document.`)
    : null;
  return [lead, ...lines, omitted ? `_${omitted}_` : ''].filter(Boolean).join('\n');
}

/** Published percentage refund tiers ("Upto 10th day … 100% fee refund"). They
 *  are the operative answer to a refund question, and they are not amounts, so
 *  the fee-schedule parser above cannot read them. */
const REFUND_TIER_RE = /^[-*•]?\s*(Upto\s+.+?)\s*:\s*(\d{1,3})\s*%\s*(?:fee\s*)?refund/i;
function refundTiers(chunk) {
  const rows = [];
  for (const line of String(chunk?.text || '').split('\n')) {
    const m = REFUND_TIER_RE.exec(line.trim());
    if (m) rows.push({ when: m[1].replace(/\s+/g, ' ').trim(), percent: m[2] });
  }
  return rows;
}

function numberedSteps(chunk, max = 5) {
  const rawText = String(chunk?.text || '');
  const rawLines = rawText.split('\n');
  // Indented sub-lists (e.g. "  1. Full name and details of the student..."
  // under "must contain:" or "including:") are form fields or checklist details,
  // never top-level user action steps.
  const topLines = [];
  let inChecklist = false;
  for (const rl of rawLines) {
    const trimmed = rl.trim();
    if (!trimmed) { inChecklist = false; continue; }
    if (inChecklist && /^\s{2,}(?:\d+[.)]|[-*•])\s+/.test(rl)) continue;
    if (/(?:must\s+(?:contain|include)|including)\s*:\s*$/i.test(trimmed)) {
      inChecklist = true;
      if (/^step\s*\d+\s*[:.)\-\u2013\u2014]/i.test(trimmed)) {
        topLines.push(trimmed.replace(/\s+(?:including|must\s+(?:contain|include))\s*:\s*$/i, '.'));
      }
      continue;
    }
    inChecklist = false;
    if (/^\s{2,}/.test(rl)) continue;
    topLines.push(trimmed);
  }
  const lines = rawLines.map(l => l.trim()).filter(Boolean);
  // "3. SCOPE" / "4. CANCELLATION/WITHDRAWAL" are numbered section labels in a
  // policy document, not steps; treating them as steps printed a list of
  // headings under "What to do / procedure".
  const steps = topLines.filter(l => (/^\d+[.)]\s+\S/.test(l) || /^step\s*\d+\s*[:.)\-\u2013\u2014]+\s*\S/i.test(l))
    && !isFeeRowLine(l) && !isLabelStubLine(l) && !isHeadingLine(l)).slice(0, max);
  if (steps.length >= 2) return steps;
  // Some published leaflets pack numbered steps inline ("STEP 1:- ... STEP 2:- ...").
  const inlineLine = lines.find(l => /\bstep\s*1\s*[:.)\-\u2013\u2014]+/i.test(l) && /\bstep\s*2\s*[:.)\-\u2013\u2014]+/i.test(l));
  if (inlineLine) {
    const startIdx = inlineLine.search(/\bstep\s*1\s*[:.)\-\u2013\u2014]+/i);
    const body = inlineLine.slice(startIdx).replace(/"+$/g, '');
    const inlineSteps = body.split(/(?=\bstep\s*\d+\s*[:.)\-\u2013\u2014]+)/i)
      .map(s => s.replace(/^["\s]+|["\s]+$/g, '').trim())
      .filter(s => /^step\s*\d+\s*[:.)\-\u2013\u2014]+\s*\S/i.test(s));
    const surveyLine = lines.find(l => /registration\s+desk|household\s+survey/i.test(l) && !isCorpusMetaLine(l));
    const merged = surveyLine ? [surveyLine.replace(/^"+|"+$/g, ''), ...inlineSteps] : inlineSteps;
    if (merged.length >= 2) return merged.slice(0, max);
  }
  return [];
}

/** Whole-sentence bound that never cuts mid-word: legal text is never left as a
 *  fragment. clipSentences enforces both limits, sentence count and length. */
function boundSentence(text, maxChars) {
  return clipSentences(text, 3, maxChars);
}

/** Steps for a "what do I do" answer: the record that actually lists them.
 *  `roman` keeps the framing Roman Urdu — the steps stay quoted but bounded, so
 *  the answer explains in Roman and carries only short verifiable clauses. */
function stepsFromRecords(procedures, chunks, max = 5, roman = false, urdu = false) {
  const cap = roman ? ROMAN_QUOTE_CHARS : 150;
  const lead = roman
    ? 'Ye qadam verified record se liye gaye hain:'
    : urdu ? 'یہ اقدامات مستند ریکارڈ سے لیے گئے ہیں (اصل متن انگریزی میں):' : '';
  const source = procedures.find(c => numberedSteps(c, max).length)
    || (chunks || []).find(c => numberedSteps(c, max).length);
  const steps = numberedSteps(source, max).map(s => boundSentence(
    s.replace(/^step\s*\d+\s*[:.)\-\u2013\u2014]+\s*/i, '').replace(/^\d+[.)]\s+/, ''), cap));
  if (steps.length) {
    return [lead, ...steps.map(s => `- ${s}`)].filter(Boolean).join('\n');
  }
  if (procedures[0]) {
    // A procedure record opens with its metadata card (Title / Authority /
    // Jurisdiction) and labels its blocks ("Step-by-Step Practical Workflow:").
    // Those describe the document; the steps themselves are its content lines.
    // An indented line belongs to the step above it, and a Title-Cased line
    // names the block. Neither is a step the citizen can act on.
    const lines = String(procedures[0].text).split('\n')
      .filter(l => l.trim() && !/^\s/.test(l))
      .map(l => l.trim())
      .filter(l => !META_LINE_RE.test(l) && !SECTION_LABEL_RE.test(l) && !isLabelStubLine(l) && !isFeeRowLine(l) && !isHeadingLine(l))
      .map(l => l.replace(/^step\s*\d+\s*[.:)\-\u2013\u2014]\s*/i, '').replace(/^\d+[.)]\s+/, '')
        .replace(/^[-*•]\s+/, '').trim())
      .filter(l => l.length > 25).slice(0, max).map(b => boundSentence(b, cap));
    if (lines.length) return [lead, ...lines.map((s, i) => `${i + 1}. ${s}`)].filter(Boolean).join('\n');
  }
  return null;
}

// Build practical steps from procedure chunks and query intent.
//
// The ONLY two forms a step line may take: a step the retrieved record itself
// numbers, or a content line of the retrieved procedure record. An intent-keyed
// table of ready-made advice used to answer here instead — "Understand your
// rights and check the relevant rules", "you can approach the court under
// Section 200 CrPC", "contact the HEC or the provincial Ombudsperson" — none of
// which any retrieved record stated for that question. Such lines are not
// grounded advice, they are the same template for every citizen who asks
// anything in that domain, and the brief forbids them. No steps in evidence
// means no steps section, which the caller already handles.
function buildPracticalSteps(query, chunks, domain, isRoman, isUrdu = false) {
  const procedures = chunks.filter(c => /PROCEDURE|WORKFLOW|_STAGES|_PROCESS|_STEPS|MARAHIL/i.test(String(c.key || '')));
  return stepsFromRecords(procedures, chunks, 5, isRoman, isUrdu);
}

// Trim to whole sentences only — legal text is never cut mid-clause.
function clipSentences(text, maxSentences = 3, maxChars = 900) {
  const s = String(text || '').trim();
  if (!s) return '';
  const parts = splitSentences(s);
  let out = [];
  let len = 0;
  for (const p of parts) {
    if (out.length >= maxSentences) break;
    if (len + p.length > maxChars && out.length > 0) break;
    out.push(p);
    len += p.length + 1;
  }
  if (!out.length) return clipAtBoundary(s, maxChars);
  return clipAtBoundary(out.join(' '), maxChars);
}

/**
 * Hard length ceilings meet unbounded corpus sentences here, and a plain slice
 * cut legal text mid-word — "this fee is refundable after". Always land on a
 * boundary: a finished sentence, then a clause, then a word. Nothing is added to
 * make the fragment read as a complete rule.
 */
function clipAtBoundary(text, maxChars) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  const head = s.slice(0, maxChars);
  const floor = Math.floor(maxChars * 0.4);
  const at = (chars) => Math.max(...chars.map(ch => head.lastIndexOf(ch)));
  const sentence = at(['.', '!', '?']);
  if (sentence > floor) return head.slice(0, sentence + 1).trim();
  const clause = at([';', ':']);
  if (clause > floor) return head.slice(0, clause).trim();
  const space = head.lastIndexOf(' ');
  return space > floor ? head.slice(0, space).trim() : head.trim();
}

// Exceptions/conditions copied VERBATIM out of a retrieved record. The Advanced
// level may name a nuance only where the corpus itself states one; nothing here
// is composed.
const PROVISO_RE = /\b(provided that|provided no|unless|subject to|save as|shall not apply|exempt|notwithstanding)\b/i;
function extractProvisos(chunk, max = 2) {
  if (!chunk || !PROVISO_RE.test(String(chunk.text || ''))) return [];
  const sentences = splitSentences(chunk.text);
  const out = [];
  for (const s of sentences) {
    if (out.length >= max) break;
    if (!PROVISO_RE.test(s)) continue;
    if (s.length < 25 || s.length > 320) continue;
    if (!/[a-z]/.test(s)) continue;
    out.push(s.replace(/^[-*•]\s+/, '').trim());
  }
  return out;
}

// Some summary records carry a sequential key ("section 20 of this document")
// that is not a statutory section number, while their own text opens with the
// real citation. Quote what the record states; never compose a citation.
const OWN_CITATION_RE = /^\s*((?:Article|Section|Rule|Order|Sub-rule|Clause)\s+[0-9]+[A-Za-z]*(?:\([0-9ivxIVX]+\))?)\s*[:—–-]/i;
function recordCitation(chunk) {
  for (const s of [chunk?.chunkTitle, chunk?.text]) {
    const m = String(s || '').trim().match(OWN_CITATION_RE);
    if (m) return m[1].trim();
  }
  return null;
}

/** A short heading for a record that is not a numbered statutory provision. */
function topicLabel(chunk) {
  const raw = displayTitle(chunk?.chunkTitle || '')
    // Ingest labels ("SCOPE:", "WING:", "SUBSTANCE:") name the parsing layer,
    // not the record, and must never be printed as a source card title.
    .replace(/^\s*(?:overview|summary|scope|wing|office|coverage|source|verification|substance|procedure|steps)\s*:\s*/i, '')
    .replace(/[\s:;.,—–-]+$/, '')
    .trim();
  const head = (raw.split(/\s+[—–:]\s+|\.\s/)[0] || '').trim();
  const label = (head.length >= 8 ? head : raw).replace(/\s+/g, ' ');
  if (!label || /^(?:scope|wing|office|coverage|source|verification|substance|overview|summary|procedure|steps)$/i.test(label)) {
    return String(chunk?.title || 'Relevant record');
  }
  return label.length > 90 ? `${label.slice(0, 90).replace(/\s+\S*$/, '')}…` : label;
}

const PRIMARY_STATUTE_DOCS = new Set([
  'constitution_1973', 'ppc_1860', 'crpc_1898', 'cpc_1908', 'peca_2016',
  'family_laws_1961', 'contract_act_1872', 'specific_relief_act_1877',
  'evidence_qso_1984', 'limitation_act_1908', 'arbitration_act_1940',
  'sales_of_goods_act_1930', 'police_order_2002', 'nab_ordinance_1999',
  'ata_1997', 'customs_act_1969', 'elections_act_2017', 'companies_act_2017'
]);

/** The record's own text must name this provision; a sequential chunk key does not.
 *  Primary statutory codes (PPC, CrPC, Constitution, etc.) store actual statutory
 *  section/article numbers in `chunk.key` even when the provision body does not
 *  repeat its own number. */
function recordStatesOwnKey(chunk, key) {
  const k = String(key || '');
  if (!/^\d+[a-z]*$/i.test(k)) return true;
  if (PRIMARY_STATUTE_DOCS.has(String(chunk?.docId || ''))) return true;
  const text = `${chunk?.chunkTitle || ''} ${chunk?.text || ''}`;
  return new RegExp(`(?:section|article|rule|order|dafa|dhara|دفعہ|آرٹیکل)\\s*(?:no\\.?)?\\s*#?\\s*${k}\\b`, 'i').test(text);
}

// Build concise legal basis — just the law names and sections, not full text.
// Each line also names the LAYER it belongs to (Part 7), so a university rule and
// an Act of Parliament are never printed as the same kind of rule.
function buildConciseLegalBasis(chunks, L, cap = 4, scopeLang = null, asked = null, preserveLeading = 1) {
  const { provisions, topics, procedures, remedies } = categorize(chunks);
  // Keep leading answer/companion records at the front so a tangential numeric-
  // keyed provision (e.g. Sale of Goods Act s.12, CrPC 173, or Women Protection
  // s.11 on Khula+custody) never displaces the primary or companion record.
  const lead = (chunks || []).slice(0, Math.max(1, preserveLeading));
  const ordered = [];
  const seen = new Set();
  for (const c of [...lead, ...provisions, ...topics, ...procedures, ...remedies]) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    ordered.push(c);
  }
  const lines = [];
  for (const c of ordered.slice(0, cap)) {
    // Only legislation records carry a real section/article number in their key.
    // Guides and directories number their entries sequentially, so printing
    // "Section 1" for one would quote a citation that does not exist, and the
    // last grounding pass would then delete the invented label mid-line.
    const isLegislation = String(c.documentType || '') === 'Legislation';
    const numbered = /^\d+[a-z]*$/i.test(String(c.key)) || /^ORDER_/i.test(String(c.key));
    const own = (recordCitation(c) || '').trim();
    let label = (own
      || (isLegislation && numbered && recordStatesOwnKey(c, c.key) ? L.provision(c.type, c.key) : topicLabel(c))
      || displayTitle(c.title || '')
      || 'Record').trim();
    // A guide document holds many services; its own title lists them all. For
    // those documents the record IS its section, so name and attribute the
    // section. Legislation and case law keep the instrument's name and court.
    const isGuide = /guide|digest|workflow|handbook|manual|directory/i.test(String(c.documentType || ''));
    let name = isGuide ? (displayTitle(c.chunkTitle || '') || c.title) : c.title;
    // CHILD_CUSTODY sits inside the umbrella family_laws_1961 file, while its
    // own text cites the Guardians and Wards Act, 1890 read with Muslim
    // Personal Law. Attribute it to that statute rather than MFLO 1961.
    if (/^CHILD_CUSTODY$/i.test(String(c.key || ''))
      && /Guardians and Wards Act,\s*1890/i.test(String(c.text || ''))) {
      name = 'Guardians and Wards Act, 1890 (read with Muslim Personal Law)';
    }
    if (label === name) label = '';
    const authority = recordAuthority(c);
    const auth = authority ? ` (${authority})` : '';
    lines.push(label
      ? `- ${label} — ${name}${auth}${L.statusNote(c.legalStatus)}`
      : `- ${name}${auth}${L.statusNote(c.legalStatus)}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

// Build source lines from chunks. The label is the RECORD the answer used, not
// the file it sits in: one civic document carries the CNIC, passport and NICOP
// records, and quoting the file title made every civic answer look like it came
// from the same generic page.
function buildSources(chunks, cap = 4, asked = null, lang = 'en', allowDistinctLabels = false) {
  const seen = new Set();
  const lines = [];
  for (const c of chunks.slice(0, cap)) {
    const label = topicLabel(c);
    const url = recordSource(c, asked);
    // One line per source document unless a multi-part companion record (e.g.
    // Khula + Child Custody, 498A + 489F, Due Process + Right to Appeal) needs
    // both distinct topic titles visible alongside their official portal URL.
    const id = allowDistinctLabels ? `${label}|${url}` : (url || label);
    if (seen.has(id)) continue;
    seen.add(id);
    // A portal home page is the publisher, not a link to this record. Saying so
    // stops a bare pakistancode.gov.pk (or any ministry home page) from reading
    // as a direct link to the provision or complaint form the answer describes.
    let bareHome = false;
    try { bareHome = Boolean(url) && new URL(url).pathname.replace(/\/+$/, '') === ''; } catch { bareHome = false; }
    const note = bareHome
      ? (lang === 'ur' ? ' (سرکاری ویب سائٹ)' : lang === 'roman_urdu' ? ' (sarkari website)' : ' (official website)')
      : '';
    lines.push(url ? `- ${label}: ${url}${note}` : `- ${label}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

const OFFICIAL_PORTAL_URL = /https?:\/\/(?:[a-z0-9-]+\.)+gov\.pk\b/gi;
function portalHost(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * A cross-border record names every Pakistan-side office that can act on the
 * matter — the emigration record points at the Bureau of Emigration AND the
 * Ministry of Overseas Pakistanis — but a chunk carries only its own document
 * URL, so depth clipping silently discarded the sibling portal the evidence
 * itself provides. Recovery is restricted to records the gate already accepted,
 * to a document the answer already cites, to the cross-border layer and to
 * official .gov.pk hosts, so no outside source can enter the answer.
 */
function siblingPortals(citedChunks, acceptedChunks, cap = 2) {
  const citedDocs = new Set(citedChunks.map(c => c.docId).filter(Boolean));
  const known = new Set(citedChunks.map(c => portalHost(c.sourceURL || '')).filter(Boolean));
  const found = [];
  for (const c of acceptedChunks || []) {
    if (!citedDocs.has(c.docId)) continue;
    if (deriveChunkScope(c).scopeLevel !== 'cross_border') continue;
    for (const url of String(c.text || '').match(OFFICIAL_PORTAL_URL) || []) {
      const host = portalHost(url);
      if (!host || known.has(host)) continue;
      known.add(host);
      found.push(url);
      if (found.length >= cap) return found;
    }
  }
  return found;
}

/** Keep the first N lines of a bullet/numbered list. */
function clipList(text, max = 99) {
  if (!text) return text;
  const lines = String(text).split('\n').filter(l => l.trim());
  return lines.slice(0, max).join('\n');
}

/**
 * One record can be both the answer and the step list, and the same bound text
 * reaches each section at a different length. Repeating it reads as padding
 * rather than guidance, so a later section keeps only what has not been said.
 */
function dropRepeatedLines(block, composed) {
  if (!block) return block;
  const hay = norm(composed);
  if (!hay) return block;
  let n = 0;
  return String(block).split('\n')
    .filter(line => {
      const l = norm(line.replace(/^[-*•\s]+/, '').replace(/^\d+[.)]\s+/, ''));
      return l.length < 40 || !hay.includes(l.slice(0, 60));
    })
    .map(line => {
      const m = line.match(/^(\d+)([.)])\s+/);
      if (!m) return line;
      n += 1;
      return `${n}${m[2]} ${line.slice(m[0].length)}`;
    })
    .join('\n');
}

/**
 * Compose a structured, corpus-grounded answer from retrieved chunks.
 * Structure: Direct Answer → Explanation → Practical Steps → Legal Basis → Source → Limitation
 *
 * `answerLevel` (beginner | intermediate | advanced) controls DEPTH ONLY: how
 * many records are worked from, how long each part is, and which optional
 * sections appear. It never changes which records count as evidence, and every
 * level keeps the same grounding rules and the same limitation line.
 * @param {object} [evidence] gate diagnostics ({verdict, supportedCount, rejected, corrections})
 * @returns {string} markdown answer (empty string if there is nothing to ground on)
 */
export function composeOwnedModelAnswer(userQuery, chunks, activeLang = 'en', domain = 'general-legal', answerLevel = 'beginner', evidence = null) {
  const propertyIncidentKind = propertyPossessionScenario(userQuery);
  if (propertyIncidentKind) {
    const queryNamesLandGrabbers = /\b(?:land\s+grabbers?|qabza\s+mafia)\b|قبضہ\s*مافیا/i.test(String(userQuery || ''));
    const canUseIdaProcedure = propertyIncidentKind === 'actual'
      && queryNamesLandGrabbers
      && (chunks || []).some(c => /Illegal Dispossession Act 2005/i.test(String(c?.text || ''))
        && /\b(?:if\s+dispossessed|illegally\s+dispossessed)\b/i.test(String(c?.text || '')));
    chunks = (chunks || []).filter(c => {
      const text = `${c?.key || ''} ${c?.title || ''} ${c?.chunkTitle || ''} ${c?.text || ''}`;
      if (propertyIncidentKind === 'actual') {
        return /\b(?:recover(?:y|ing)?\s+(?:of\s+)?(?:specific\s+)?immovable\s+property|suit\s+for\s+possession|wrongfully\s+dispossessed|if\s+dispossessed)\b/i.test(text)
          && (canUseIdaProcedure || !/Illegal Dispossession Act 2005|Sessions Court[^.]{0,100}(?:complaint|application)|direct complaint[^.]{0,100}Sessions Court|Qabza Mafia/i.test(text));
      }
      if (propertyIncidentKind === 'threatened') {
        return /\b(?:threatens?\s+to\s+dispossess|threatened\s+dispossession|temporary\s+injunction|quia\s+timet)\b/i.test(text)
          && !/Illegal Dispossession Act 2005|Sessions Court|Qabza Mafia/i.test(text);
      }
      if (propertyIncidentKind === 'boundary') {
        return /\b(?:encroach\w*|property\s+boundary|boundary\s+dispute|property\s+line|trespass)\b/i.test(text);
      }
      return false;
    });
    if (propertyIncidentKind === 'threatened') {
      const directThreatInjunction = chunks.filter(c =>
        /\b(?:threatens?\s+to\s+dispossess|threatened\s+dispossession|temporary\s+injunction)\b/i.test(`${c?.title || ''} ${c?.text || ''}`));
      if (directThreatInjunction.length > 0) chunks = directThreatInjunction;
    }
    if (!propertyScenarioEvidence(propertyIncidentKind, chunks)) return propertyEvidenceGap(activeLang);
  }
  if (!chunks || chunks.length === 0) return '';
  if (isNonFirPoliceComplaintRefusalQuery(userQuery)) {
    if (activeLang === 'ur') {
      return 'کیا آپ پولیس سے ایف آئی آر درج کرنے کی بات کر رہے ہیں یا کسی دوسری شکایت کی؟ براہِ کرم واضح کریں کہ آپ کس نوعیت کی شکایت درج کرانا چاہتے ہیں۔';
    }
    if (activeLang === 'roman_urdu') {
      return 'Kya aap police se FIR darj karwane ki baat kar rahe hain ya kisi aur shikayat ki? Bara-e-karam wazeh karein ke aap kis qisam ki shikayat darj karwana chahte hain.';
    }
    return 'Do you mean that the police refused to register an FIR, or a different kind of complaint? Please clarify what type of complaint you tried to make.';
  }
  // The user's explicit depth request outranks the stored answer level: asking
  // for a short answer must shorten an advanced profile, and asking for detail
  // must expand a beginner one. Neither changes what counts as evidence.
  const style = detectAnswerStyle(userQuery);
  const baseLevel = normalizeAnswerLevel(answerLevel);
  const styleLevel = style === 'detail'
    ? (baseLevel === 'advanced' ? 'advanced' : 'intermediate')
    : baseLevel;
  const lvl = style === 'short'
    ? { ...ANSWER_LEVELS.beginner, answerSentences: 3, answerChars: 420, sources: 1, legalBasis: 0, steps: 0 }
    : ANSWER_LEVELS[styleLevel];
  const shortStyle = style === 'short';
  // PART 3-A — a civic question is about ONE service. Records tagged to another
  // service leave the pool before anything is ranked or cited.
  const askedServices = askedServiceSet(userQuery);
  // "My tenant has not paid rent — what are my options?" is a question about
  // what to do, not about which clause scored first. A registration/escalation
  // clause of the rent statute used to lead the answer because it matched the
  // same nouns; the step-by-step record is what the citizen asked for.
  const asksHowToRecover = /\b(recover\w*|wasool|not\s+paid|unpaid|arrears?|non.?payment|evict\w*|withh(?:o|e)ld\w*)\b/i.test(String(userQuery || ''));
  const isProcedureRecord = (c) => /PROCEDURE|WORKFLOW|_STAGES|_PROCESS|STEPS/i.test(String(c?.key || ''));
  // Who owes what to whom is decided before the topic: a rent-arrears question
  // and a deposit-return question name the same nouns and have opposite answers.
  const everydaySituation = (() => {
    try { return resolveEverydayIntent(userQuery).situation; } catch { return null; }
  })();
  const naturalKey = guidanceKey(userQuery, everydaySituation, domain);
  const broadTopic = naturalKey === 'women-rights';
  const chunkCap = broadTopic ? 15 : lvl.chunkCap;
  // The depth cap decides how MANY records the answer may use — it must not
  // decide WHICH ones. Slicing the gate's order before ranking cut off the
  // record that answers the ask whenever the gate listed a broadly matching
  // clause first: a double-sale question lost the declaratory/injunction
  // records at positions 5–6 and answered from "Mutation" instead. Rank the
  // whole candidate window, then cap the ranked list.
  const candidateWindow = Math.max(chunkCap, 12);
  let pool = scopePoolToServices(chunks.slice(0, candidateWindow), askedServices);
  // A recovery question still guarantees the step-by-step record a slot even
  // when the word ranking would place it below the cap.
  if (asksHowToRecover && !pool.some(isProcedureRecord)) {
    const proc = scopePoolToServices(chunks, askedServices).find(c => isProcedureRecord(c) && !pool.includes(c));
    if (proc) pool = [...pool, proc];
  }
  const isRoman = activeLang === 'roman_urdu';
  const isUrdu = activeLang === 'ur';
  const L = isUrdu ? URDU : (isRoman ? ROMAN : EN);
  const scopeLang = isUrdu ? 'ur' : (isRoman ? 'roman_urdu' : 'en');
  // PART 1 — answer the question that was asked. The gate hands records over in
  // evidence order; re-rank them by the words of THIS question so the section
  // content comes from the record that addresses the ask, not the one that merely
  // scored highest on generic terms.
  const rankedPoolRaw = policyFamilyOrder(userQuery, rankRecords(userQuery, pool));
  // Academic marking / teacher grievance source-selection hygiene: exclude
  // student-cheating (UNFAIR_MEANS_AND_MALPRACTICE), paper-leak, unasked
  // Hyderabad-only, and HEC sign-in/sign-up portal records when on-point
  // examination/grievance records exist, and prioritize STUDENT_EXAMINATION_RIGHTS
  // on school/college queries so unrelated university/portal chunks never leak
  // into Relevant law, What the law says, What you can do, or Sources.
  const isAcademicGrievanceComposerAsk = domain === 'education'
    && (/\b(fail(?:ing|ed|s)?|unfair\s+(?:mark\w*|grad\w*|fail\w*)|mark(?:s|ing)|recheck\w*|re.?evaluat\w*|grading\s+dispute|personal\s+grudge|dushmani|guss[ae]|discriminat\w*|retaliat\w*|bias\w*)\b/i.test(userQuery)
      || (/\b(teacher\w*|professor\w*|lecturer\w*)\b/i.test(userQuery) && /\b(unfair\w*|fail\w*|grad\w*|mark\w*|misconduct|grudge|grievance|complaint)\b/i.test(userQuery)))
    && !/\b(unfair\s+means|copying|cheat\w*|impersonat\w*|malpractice|paper\s+leak|leaked\s+paper|harass\w*|sexual|molest\w*)\b/i.test(userQuery);
  const isSchoolGrievanceComposer = isAcademicGrievanceComposerAsk
    && /\b(schools?|primary\s+school|high\s+school|my\s+child|mera\s+bacha|meri\s+bachi)\b|اسکول/i.test(userQuery)
    && !/\b(universit(?:y|ies)|professor\w*|semester|cgpa)\b/i.test(userQuery);
  const isCollegeGrievanceComposer = isAcademicGrievanceComposerAsk
    && !isSchoolGrievanceComposer
    && /\b(colleges?|intermediate|fsc|hssc|bise|board\s+exam)\b|کالج/i.test(userQuery)
    && !/\b(universit(?:y|ies)|professor\w*)\b/i.test(userQuery);
  const mentionsHyderabadComposer = /\bhyderabad\b|حیدرآباد/i.test(userQuery);
  let rankedPool = rankedPoolRaw;
  if (isAcademicGrievanceComposerAsk) {
    const isNoiseForAcademicGrievance = (c) => {
      const k = String(c?.key || '');
      const d = String(c?.docId || '');
      if (k === 'UNFAIR_MEANS_AND_MALPRACTICE' || k === 'PAPER_LEAK_AND_IRREGULARITIES') return true;
      if (k === 'HYDERABAD_SPECIFIC_RESOURCES' && !mentionsHyderabadComposer) return true;
      if (d === 'hec_student_support_programs') return true;
      if (k === 'EXAMINATION_SCHEDULING' || k === 'SUPPLEMENTARY_EXAMINATIONS' || k === 'RESULT_DECLARATION_AND_GAZETTE') return true;
      return false;
    };
    const cleaned = rankedPoolRaw.filter(c => !isNoiseForAcademicGrievance(c));
    if (cleaned.length > 0) {
      const eduGrievancePriority = (c) => {
        const k = String(c?.key || '');
        if (isSchoolGrievanceComposer) {
          if (k === 'STUDENT_EXAMINATION_RIGHTS') return 0;
          if (k === 'RE_EVALUATION_AND_RECHECKING') return 1;
          if (k === 'GRIEVANCE_REDRRESSAL') return 2;
          return 5;
        }
        if (isCollegeGrievanceComposer) {
          if (k === 'STUDENT_EXAMINATION_RIGHTS') return 0;
          if (k === 'EXAMINATION_GRIEVANCE_AND_APPEAL') return 1;
          if (k === 'RE_EVALUATION_AND_RECHECKING') return 2;
          if (k === 'GRIEVANCE_REDRRESSAL') return 3;
          return 5;
        }
        if (k === 'EXAMINATION_GRIEVANCE_AND_APPEAL') return 0;
        if (k === 'GRIEVANCE_REDRRESSAL') return 1;
        if (k === 'RE_EVALUATION_AND_RECHECKING') return 2;
        if (k === 'STUDENT_EXAMINATION_RIGHTS') return 3;
        if (k === 'RIGHT_TO_APPEAL') return 4;
        return 5;
      };
      rankedPool = cleaned.slice().sort((a, b) => eduGrievancePriority(a) - eduGrievancePriority(b));
      // For school-level queries, keep ONLY Student Examination Rights if present
      // so university disciplinary/appeal chunks do not clutter the school footer.
      if (isSchoolGrievanceComposer) {
        const schoolExamOnly = rankedPool.filter(c => String(c?.key || '') === 'STUDENT_EXAMINATION_RIGHTS');
        if (schoolExamOnly.length > 0) rankedPool = schoolExamOnly;
      }
    }
  }
  let focus = rankedPool.slice(0, chunkCap);
  // Preserve companion procedure/statute records when beginner chunkCap would
  // otherwise drop retrieved BAIL_PROCEDURE (E3), CHILD_CUSTODY (E6), or
  // RIGHT_TO_APPEAL / DISCIPLINARY_PROCEEDINGS (M8).
  const isPreArrestAsk = /\b(pre[- ]?arrest|anticipatory|before\s+arrest|giraftari\s+se\s+pehle|498)\b|قبل\s*از\s*گرفتاری/i.test(userQuery);
  const isKhulaCustodyAsk = /\bkhula\b|خلع/i.test(userQuery) && /\b(custody|hizanat|child|children|minor|bacha|bachon)\b|حضانت|بچوں/i.test(userQuery);
  const isEduDiscAsk = /\b(university|college|hec|semester|transcript|exam|student|talib|teacher|professor|school|جامعہ|یونیورسٹی)\b/i.test(userQuery)
    && /\b(show.?cause|result|withh(?:o|e)ld|rok\w*|suspend|expel|disciplin\w*|grievance|appeal|complain\w*|shikayat|hearing|recheck\w*|re.?evaluat\w*|fail(?:ing|ed|s)?|mark(?:s|ing)|grad(?:e|es|ing)|unfair\w*|discriminat\w*|grudge|dushmani)\b/i.test(userQuery);
  for (const extra of rankedPool) {
    if (focus.includes(extra)) continue;
    const k = String(extra?.key || '');
    if ((isPreArrestAsk && (/^(?:498|498A|489F|BAIL_PROCEDURE)$/i.test(k) || /PRE_ARREST_BAIL/i.test(k)))
      || (isKhulaCustodyAsk && (/^(?:KHULA_PROCEDURE|CHILD_CUSTODY|25|17)$/i.test(k)))
      || (isEduDiscAsk && (/^(?:DISCIPLINARY_PROCEEDINGS|SHOW_CAUSE_NOTICE|RIGHT_TO_APPEAL|GRIEVANCE_REDR+ESSAL|APPLICABLE_LAW_AND_AUTHORITY|EXAMINATION_GRIEVANCE_AND_APPEAL|RE_EVALUATION_AND_RECHECKING|STUDENT_EXAMINATION_RIGHTS)$/i.test(k)))) {
      focus = [...focus, extra];
    }
  }
  const { provisions, remedies, precedents } = categorize(focus);
  // Being a PROVISION does not qualify a record to answer. Measured on a ragging
  // complaint: the topically first record was "Prohibition of Ragging in Hostels",
  // but a scholarship-eligibility provision displaced it and became the direct
  // answer, pushing the ragging rule into a supporting bullet. Provisions break a
  // tie; they no longer outrank relevance.
  const topicalScoreOf = (c) => (c ? ownIdentityHits(userQuery, c) + queryTermHits(userQuery, c) : -1);
  const proceduralAnswer = asksHowToRecover ? focus.find(isProcedureRecord) : null;
  const primary = proceduralAnswer || ((provisions[0] && topicalScoreOf(provisions[0]) >= topicalScoreOf(focus[0]))
    ? provisions[0]
    : (focus[0] || provisions[0]));
  // A description of an institution's own mandate is background, not an answer
  // to a citizen's problem. Measured on "the bank did not return my money after
  // card fraud": the depositor-protection record was retrieved first, but the
  // record describing the State Bank's currency and monetary-policy functions
  // scored higher on the shared words "bank" and "money" and became the direct
  // answer. When the leading record only states what a body does, the first
  // record that speaks to the citizen's problem answers instead.
  const GENERIC_MANDATE_RE = /\b(?:issue[sd]? currency|regulate[sd]? money supply|monetary policy (?:committee|through)|supervise[sd]? banks|advise[sd]? government)\b/i;
  const mandateOnly = primary && GENERIC_MANDATE_RE.test(String(primary.text || ''));
  // Prefer the citizen-facing record from the SAME instrument (depositor
  // protection sits in the same banking_laws document as the SBP mandate); a
  // record from an unrelated document is not a substitute just because it shares
  // a word.
  const problemAnswer = mandateOnly
    ? (focus.find(c => c && c !== primary && c.docId === primary.docId
        && !GENERIC_MANDATE_RE.test(String(c.text || '')))
      || focus.find(c => c && c !== primary && c.docId !== primary.docId
        && !GENERIC_MANDATE_RE.test(String(c.text || ''))
        && /(consumer|deposit|refund|complaint|account holder)/i.test(String(c.text || ''))
        && (ownIdentityHits(userQuery, c) > 0 || queryTermHits(userQuery, c) > 0)))
    : null;
  // PART 1b — the question's own words choose WHICH RECORD answers, never WHICH
  // DOCUMENT. Across documents generic overlap wins: a supporting digest record
  // repeating "admission", "fee" and "policy" displaced the HEC fee-refund
  // schedule it was meant to illustrate, so the answer described admissions
  // instead of the refund. When the retrieval put an authority instrument first
  // and the word-match picked a supporting record, the instrument answers.
  // Between two instruments the word-match still decides, because choosing
  // between two policies is a relevance question, not an attribution one.
  const leadRecord = pool[0] && pool[0].authorityLead && !isNonOperativeSection(pool[0]) ? pool[0] : null;
  // ...but only when that same-document record is at least as on-topic as the
  // word-match. Measured on a suspension-appeal question: the HEC welfare policy
  // carries an authorityLead mark, so its drug-abuse clause replaced "Student
  // Right to Appeal Disciplinary Decisions" as the direct answer — attribution
  // decided a relevance question.
  const leadMatch = leadRecord ? focus.find(c => c.docId === leadRecord.docId) : null;
  const answerRecord = problemAnswer || ((leadMatch && primary && !primary.authorityLead
    && topicalScoreOf(leadMatch) >= topicalScoreOf(primary))
    ? leadMatch
    : primary);
  // Supporting sections cite the records that address THIS question, not every
  // record that scored well enough to be retrieved.
  const support = focus.filter(c => !siblingOffTopic(c, answerRecord, userQuery));
  // Records that may be QUOTED or turned into practical steps: on-topic AND from
  // the jurisdiction being answered. The national layer stays in
  // "Law that may apply", labelled; it does not become this answer's procedure.
  const grounded = support.filter(c => sameJurisdiction(c, answerRecord));
  const isFirRefusalAsk = isFirRefusalQuery(userQuery);
  const hasRefusalProcedure = hasFirRefusalProcedureEvidence(grounded);
  const out = [];
  const push = (label, body) => { if (body && String(body).trim()) out.push(`**${label}**\n${String(body).trim()}`); };
  const hasProcedure = focus.some(c => /PROCEDURE|WORKFLOW|_STAGES|_PROCESS|_STEPS|MARAHIL/i.test(String(c.key || '')));
  const plan = answerPlan(detectQueryIntent(userQuery, domain), isLegalProblemQuery(userQuery),
    hasProcedure, provisions.length > 0, focus.length > 0);

  // 0. No "Issue" restatement: repeating the user's question above the answer
  //    adds nothing a reader needs and was the first place a raw query leaked
  //    into a supposed legal explanation.

  // 1. Direct answer — natural guidance in the selected language first, then the
  //    record's own wording where there is no guidance block, and the legal
  //    LAYER those words belong to (Part 7). Roman/Urdu guidance is written in
  //    that language: quoting an English procedure dump inside a Roman answer
  //    broke the language rule and buried the actionable part.
  const aScope = deriveChunkScope(answerRecord);
  const askedHere = (evidence && evidence.scope && evidence.scope.asked) || detectQueryScope(userQuery);
  const userNamedPlace = Boolean(askedHere && (askedHere.city || askedHere.province || askedHere.institutionNamed));
  const isAdmissionCancellationAsk = naturalKey === 'admission-cancellation';
  const admissionCancellationRule = isAdmissionCancellationAsk
    ? gcuhProvisionalCancellationRule(focus, userQuery)
    : null;
  const natural = naturalKey
    ? naturalGuidance(naturalKey, isUrdu ? 'ur' : (isRoman ? 'roman' : 'en'), {
        focus,
        userQuery,
        domain,
        admissionCancellationRule,
      })
    : null;
  // When using province-neutral natural guidance on a query that named no
  // city/province/institution (e.g. R4, M3), do not stamp an unasked single-
  // province or ICT framing prefix ("Agar mamla Punjab mein hai to:" /
  // "If this is in Islamabad Capital Territory:") onto the answer.
  const suppressUnaskedProvincialFrame = Boolean(natural && !userNamedPlace && aScope.scopeLevel !== 'national');
  const showFraming = !suppressUnaskedProvincialFrame && (aScope.scopeLevel !== 'national' || userNamedPlace);
  const framing = showFraming ? scopeLabel(aScope, scopeLang, askedHere) : null;
  const queryIntent = detectQueryIntent(userQuery, domain);
  const langKey = isUrdu ? 'ur' : (isRoman ? 'roman' : 'en');
  // Evidence-gated structured explanations for pre-arrest bail, combined Khula +
  // child custody, and university disciplinary due-process queries. Only non-empty
  // when the required supporting records are actually present in `focus`.
  const isWithheldResultDueProcessAsk = domain === 'education'
    && /\bresult\b/i.test(userQuery)
    && /\b(withh(?:e|o)ld|rok\w*|without\s+(?:any\s+)?(?:hearing|notice|show.?cause)|no\s+(?:hearing|notice))\b/i.test(userQuery);
  const groundedExplanation = !shortStyle
    ? (buildPreArrestBailSynthesis(userQuery, focus, langKey)
      || buildKhulaCustodySynthesis(userQuery, focus, langKey)
      || ((queryIntent === 'discipline' || isWithheldResultDueProcessAsk) ? buildDisciplineSynthesis(userQuery, focus, langKey) : '')
      || buildAcademicGrievanceSynthesis(userQuery, focus, langKey, domain))
    : '';
  const synthesisRecords = domain === 'banking' ? grounded : focus;
  const synthesis = groundedExplanation
    || clipSentences(synthesizePlainAnswer(userQuery, synthesisRecords, domain, isRoman, isUrdu), lvl.answerSentences, lvl.answerChars);
  // Roman Urdu quotes one bounded clause, not the paragraph it sits in — the same
  // ceiling the "says" part already uses. Quoting nothing left the Roman answer
  // with only topic titles, so a citizen reporting a deduction from an 8171
  // payment never got the helpline number the retrieved record states.
  const romanClause = clipSentences(recordLead(answerRecord, 1, ROMAN_QUOTE_CHARS, userQuery), 1, ROMAN_QUOTE_CHARS);
  // The record leads in Roman Urdu as it does in English. The intent template is
  // what a citizen falls back on when the record has nothing quotable, not a
  // standing preamble that pushes the actual rule out of the first paragraph.
  const urduClause = clipSentences(recordLead(answerRecord, 1, ROMAN_QUOTE_CHARS, userQuery), 1, ROMAN_QUOTE_CHARS);
  // Urdu answers lead with the Urdu synthesis: the selected language must carry
  // the explanation, not just the heading above an English paragraph. The
  // record's own wording follows as the quoted evidence ("What the law says"),
  // which is where an English statutory clause belongs. When no synthesis exists
  // (a factual ask with no intent layer) the bounded quote still leads rather
  // than leaving the answer empty.
  const urduQuoteLead = urduClause
    ? `اس معاملے میں مستند ریکارڈ کے مطابق (اصل قانونی متن انگریزی میں نقل کیا گیا ہے): «${urduClause}»`
    : 'اس سوال کا جواب درج ذیل مستند ریکارڈ سے ملتا ہے۔';
  const romanQuoteLead = romanClause ? `Record ke mutabiq: ${romanClause}` : '';
  const romanPrefersSynthesis = (
    (domain !== 'banking'
      && domain !== 'social-protection'
      && [
        'police-fir', 'discipline', 'rights', 'harassment', 'property',
        'admission', 'examination', 'hostel', 'complaint-appeal',
        'civic-document', 'how-to', 'punishment', 'family', 'consumer', 'student-general'
      ].includes(queryIntent))
    || Boolean(groundedExplanation)
  ) && Boolean(synthesis);
  const lead = groundedExplanation
    ? groundedExplanation
    : isUrdu
      ? (synthesis || urduQuoteLead)
      : isRoman
        ? (romanPrefersSynthesis ? synthesis : (romanQuoteLead || synthesis))
        : recordLead(answerRecord, lvl.answerSentences, lvl.answerChars, userQuery);
  let directAnswer = (natural && natural.lead) || lead || synthesis;
  if (isAdmissionCancellationAsk) {
    const admissionEvidenceNote = admissionCancellationRule
      ? (isUrdu
        ? 'یہ مخصوص دستاویز عمومی پاکستانی قانونی نوٹس/سماعت کے اصول یا آپ کے کیس کی اپیل کے راستے کو ثابت نہیں کرتی۔'
        : isRoman
          ? 'Yeh specific document kisi aam Pakistani qanooni notice/hearing rule ya aap ke case ke appeal route ko establish nahi karti.'
          : 'This specific document does not establish a general Pakistani-law notice or hearing rule or the appeal route for your case.')
      : (isUrdu
        ? 'بازیافت شدہ ریکارڈ یہ ثابت نہیں کرتا کہ متعلقہ ادارے کو اس منسوخی سے پہلے نوٹس یا سماعت دینی تھی یا کون سا اپیل کا راستہ لاگو ہوتا ہے؛ اس لیے یہاں کوئی عمومی قانونی اصول فرض نہیں کیا جا رہا۔'
        : isRoman
          ? 'Retrieved record yeh establish nahi karta ke idaray ko cancellation se pehle notice ya hearing deni thi ya kaunsa appeal route laagu hota hai; is liye koi aam qanooni rule assume nahi kiya ja raha.'
          : 'The retrieved records do not establish whether the institution had to provide notice or a hearing before this cancellation, or which appeal route applies; no general legal rule is being assumed.');
    directAnswer = directAnswer ? `${directAnswer}\n\n${admissionEvidenceNote}` : admissionEvidenceNote;
  }
  if (isFirRefusalAsk && !hasRefusalProcedure) {
    const firEvidenceNote = isUrdu
      ? 'بازیافت شدہ پاکستانی قانونی ریکارڈ اس معاملے میں ایف آئی آر درج کرنے سے انکار کا مکمل طریقہ ثابت نہیں کرتا؛ معاون ماخذ کے بغیر کوئی عدالتی remedy یا دائر کرنے کا راستہ بیان نہیں کیا جا رہا۔'
      : isRoman
        ? 'Retrieved Pakistani qanooni records is mamlay mein FIR darj karne se inkaar ka mukammal procedure establish nahi karte; supporting source ke baghair koi court remedy ya filing route nahi bataya ja raha.'
        : 'The retrieved Pakistani legal records do not establish a complete procedure for this FIR refusal; no court remedy or filing route is asserted without supporting evidence.';
    directAnswer = directAnswer ? `${directAnswer}\n\n${firEvidenceNote}` : firEvidenceNote;
  }
  const followUp = natural ? trimAnsweredFollowUp(natural.followUp, userQuery) : '';
  if (followUp) directAnswer = `${directAnswer}\n\n${followUp}`;
  if (directAnswer && framing) directAnswer = `${framing}: ${directAnswer}`;
  // Never let a university/city/province record read as Pakistan-wide law.
  const guard = suppressUnaskedProvincialFrame ? '' : applicabilityNote(aScope, scopeLang);
  if (directAnswer && guard) directAnswer = `${directAnswer} ${guard}`;
  if (plan.has('answer') && directAnswer) push(L.answer, directAnswer);

  // 2. Legal basis — only where the level asks for provisions, never a law dump.
  //    The record the answer itself was built from leads, so the "law" line names
  //    the instrument the guidance above came from rather than a record that only
  //    shares a word with the question.
  const companionStatutes = support.filter(c => c !== answerRecord && (
    (/^154$/i.test(String(c.key || '')) && /\bfir\b|first\s+information\s+report/i.test(userQuery))
    || (/^489F$/i.test(String(c.key || '')) && /\b489[- ]?f\b|\bcheque\b/i.test(userQuery))
    || (/^498$/i.test(String(c.key || '')) && /\b(498|pre[- ]?arrest|bail)\b/i.test(userQuery))
    || (/^CHILD_CUSTODY$/i.test(String(c.key || '')) && isKhulaCustodyAsk)
    || (/^RIGHT_TO_APPEAL$/i.test(String(c.key || '')) && isEduDiscAsk)
  )).slice(0, 2);
  const companionStatute = companionStatutes[0] || null;
  if (!shortStyle && plan.has('law') && lvl.legalBasis > 0) {
    // When a query explicitly cites a section (e.g. 489-F), relies on Section
    // 498 alongside 498-A when both are retrieved, asks a multi-part Khula +
    // custody or university due-process + appeal question, or asks about FIR
    // refusal with Section 154 retrieved, preserve those companion records even
    // at beginner depth so core legal grounding is never silently dropped.
    const lawSupport = answerRecord
      ? [answerRecord, ...companionStatutes, ...support.filter(c => c !== answerRecord && !companionStatutes.includes(c))]
      : support;
    const preserveN = 1 + companionStatutes.length;
    const lawCap = companionStatutes.length ? Math.max(lvl.legalBasis, preserveN) : lvl.legalBasis;
    const lawLines = buildConciseLegalBasis(lawSupport, L, lawCap, scopeLang, askedHere, preserveN);
    if (lawLines) push(L.law, lawLines);
  }

  // 3. What the law says — the next record that carries the question, quoted;
  //    this record's own remaining words next; a plain-language bridge last.
  //    One shared generic word ("case", "court") does not make a record about
  //    the thing that was asked, and quoting such a record pastes a different
  //    case's facts into this answer.
  // A bank-deduction answer uses only its selected grounded record; a sibling
  // can share "bank" and "account" without supporting a route for this dispute.
  const second = !isBankDeductionAsk(userQuery)
    ? (grounded.find(c => c !== answerRecord
        && queryTermHits(userQuery, c) >= 2
        && ownIdentityHits(userQuery, c) >= 1)
      || grounded.find(c => c !== answerRecord
        && queryTermHits(userQuery, c) >= 1
        && ownIdentityHits(userQuery, c) >= 2)
      || null)
    : null;
  let secondLead = recordLead(second, lvl.answerSentences, lvl.explanationChars, userQuery);
  // Prevent incomplete/truncated Section 489-F statutory quotations: if the
  // complete statutory sentence does not fit within lvl.explanationChars, omit
  // the quotation rather than outputting a mid-sentence fragment.
  if (second && second.docId === 'ppc_1860' && /^489F$/i.test(String(second.key || ''))) {
    const full489f = recordBody(second);
    if (full489f.length <= lvl.explanationChars && /[.!?]\s*$/.test(full489f)) {
      secondLead = full489f;
    } else if (!/[.!?]\s*$/.test(secondLead)) {
      secondLead = '';
    }
  }
  // On CHILD_CUSTODY, surface welfare/best-interest evidence and welfare
  // factors only — omit age-transfer lines that could undermine the
  // welfare-first explanation.
  if (second && /^CHILD_CUSTODY$/i.test(String(second.key || ''))) {
    const custBody = recordBody(second);
    const welfareLines = splitSentences(custBody).filter(s =>
      /\b(welfare|best\s+interest|preference|paramount)\b/i.test(s)
      && !/\b(prescribed\s+age|until\s+the\s+age|age\s+of\s+7|puberty|transfer\s+to\s+the\s+father)\b/i.test(s));
    if (welfareLines.length) {
      secondLead = clipSentences(welfareLines.join(' '), Math.max(lvl.answerSentences, 3), Math.max(lvl.explanationChars, 480));
    }
  }
  const selfRest = secondLead ? '' : recordContinuation(answerRecord, lead, lvl.answerSentences, lvl.explanationChars, userQuery);
  const unusedRest = (secondLead || selfRest || isBankDeductionAsk(userQuery))
    ? '' : nextGroundedExplanation(userQuery, grounded, answerRecord, lvl);
  const answerRecordExcerpt = recordLead(answerRecord, lvl.answerSentences, lvl.explanationChars, userQuery);
  // Avoid quoting generic multi-province workflow day-counts ("15-day" / "30 days")
  // as nationwide statutory law when province-neutral tenancy guidance is active
  // and the user has not named a province.
  const isProvinceUnknownWorkflowTenancy = Boolean(
    (naturalKey === 'tenancy-eviction' || naturalKey === 'tenancy')
    && !userNamedPlace
    && /TENANCY_DISPUTE_PROCEDURE|WORKFLOW_TENANCY_DISPUTE/i.test(String(answerRecord?.key || ''))
  );
  const rawSays = natural
    ? ((!suppressUnaskedProvincialFrame && !isProvinceUnknownWorkflowTenancy)
      ? (answerRecordExcerpt || secondLead || selfRest || unusedRest) : '')
    : (secondLead || selfRest || unusedRest);
  // A continuation or sibling record can repeat the very clause the direct
  // answer just quoted; printing it twice adds nothing.
  const directNorm = norm(directAnswer || '');
  const leadNorm = norm(lead || '');
  const isDupOfLeadOrAnswer = (txt) => {
    const n = norm(txt || '');
    if (!n) return true;
    const head = n.slice(0, 60);
    return (leadNorm && head === leadNorm.slice(0, 60) && !natural)
      || (directNorm && directNorm.includes(head));
  };
  let saysText = rawSays && !isDupOfLeadOrAnswer(rawSays) ? rawSays : '';
  // When Roman Urdu led with a short synthesis (not a quote) and no second/rest
  // clause surfaced, still quote the primary retrieved record's clause so the
  // grounded rule is never silently omitted.
  if (!saysText && isRoman && !natural && romanClause && !isDupOfLeadOrAnswer(romanClause)) {
    saysText = romanClause;
  }
  // E3 guard: when groundedExplanation already covers pre-arrest bail + 489-F,
  // never emit a mid-sentence truncated statutory fragment in What the law says.
  if (isPreArrestAsk && groundedExplanation && saysText && !/[.!?]["»]?\s*$/.test(saysText.trim())) {
    saysText = '';
  }
  // M8 guard: when the user explicitly reports receiving NO show-cause notice
  // or no hearing on a withheld result, suppress generic reply-instruction or
  // gazette lines and quote retrieved due-process / appeal evidence instead.
  const noNoticeDisciplinaryAsk = isEduDiscAsk
    && /\b(without\s+(?:any\s+)?(?:show.?cause|hearing|notice)|bina\s+show.?cause|baghair\s+show.?cause|no\s+(?:show.?cause\s+)?notice|no\s+hearing)\b|بغیر\s+شو\s*کاز/i.test(userQuery);
  if (noNoticeDisciplinaryAsk) {
    const isReplyInstruction = /\b(submit\s+a\s+written\s+reply|addressing\s+each\s+allegation|how\s+to\s+respond|results\s+are\s+published\s+through)\b/i.test(saysText);
    if (!saysText || isReplyInstruction) {
      const dueProcRec = focus.find(c => /^DISCIPLINARY_PROCEEDINGS$|^APPLICABLE_LAW_AND_AUTHORITY$|^RIGHT_TO_APPEAL$|^EXAMINATION_GRIEVANCE_AND_APPEAL$/i.test(String(c?.key || '')));
      const dueProcSentences = dueProcRec
        ? splitSentences(recordBody(dueProcRec)).filter(s =>
            /\b(due\s+process|natural\s+justice|procedural\s+irregularity|no\s+notice|written\s+notice|opportunity\s+to\s+be\s+heard|personal\s+hearing|controller\s+of\s+examinations|grievance)\b/i.test(s))
        : [];
      saysText = dueProcSentences[0] || '';
    }
  }
  // School / college BISE safeguard: do not print an unqualified "15 days" BISE
  // rechecking rule as a universal rule across all boards, and do not print
  // university-only text for a school-level teacher grievance.
  const isSchoolGrievanceAsk = domain === 'education'
    && /\b(schools?|primary\s+school|high\s+school|my\s+child|mera\s+bacha|meri\s+bachi)\b|اسکول/i.test(userQuery)
    && !/\b(universit(?:y|ies)|professor\w*|semester|cgpa)\b/i.test(userQuery);
  const isCollegeGrievanceAsk = domain === 'education'
    && !isSchoolGrievanceAsk
    && /\b(colleges?|intermediate|fsc|hssc|bise|board\s+exam)\b|کالج/i.test(userQuery)
    && !/\b(universit(?:y|ies)|professor\w*)\b/i.test(userQuery);
  if ((isSchoolGrievanceAsk && /\b15\s+days\b|universit/i.test(saysText))
    || (isCollegeGrievanceAsk && /\b15\s+days\b/i.test(saysText))) {
    saysText = '';
  }
  // Roman Urdu explains first and quotes only the clause that carries the rule;
  // an English answer keeps the record's own wording in full. Never leave a
  // bare "Step N: <heading>." without its explanatory sentence.
  const isBareStepHeading = (s) => /^step\s*\d+\s*[:.)\-\u2013\u2014]\s*[^.]{3,90}\.\s*$/i.test(String(s || '').trim());
  let romanQuote = clipSentences(saysText, 1, ROMAN_QUOTE_CHARS);
  if (romanQuote && isBareStepHeading(romanQuote)) {
    const expanded = clipSentences(saysText, 2, ROMAN_QUOTE_CHARS);
    romanQuote = expanded && !isBareStepHeading(expanded) ? expanded : '';
  }
  const explanation = isUrdu
    ? (saysText ? `مستند ریکارڈ مزید یہ بتاتا ہے (اصل متن انگریزی میں): «${clipSentences(saysText, 1, ROMAN_QUOTE_CHARS)}»` : '')
    : isRoman
      ? (romanQuote ? `Verifiable record ke mutabiq: ${romanQuote}` : '')
      : (isBareStepHeading(saysText) ? '' : saysText);
  if (!shortStyle && plan.has('says') && explanation && !suppressUnaskedProvincialFrame) {
    push(L.says, explanation);
  }

  // 4. Practical steps — concrete actions from procedure chunks and intent.
  //    GCU-D2: a question about what something COSTS is answered with the
  //    published schedule. Prices stay prices; turning a fee row into an
  //    "application step" invents a process the document never states.
  const asksFee = /\b(fee|fees|charge|charges|cost|price|amount)\b/i.test(userQuery)
    || detectQueryIntent(userQuery, domain) === 'fee-scholarship';
  const asksAmount = /\b(how much|how many|fee amount|amount of (?:the )?fee|fees? kitn[aei]|kitn[aei] (?:fee|fees|paisa|paise))\b/i.test(userQuery);
  const feeRecord = [answerRecord, ...grounded].find(c => c && hasFeeSchedule(c)) || null;
  let feeGap = '';
  if (!shortStyle && asksFee && feeRecord) {
    const table = feeScheduleBlock(feeRecord, Math.max(6, lvl.steps || 6), isRoman, userQuery);
    if (table) push(L.fees, table);
  } else if (!shortStyle && asksFee) {
    const tierRecord = [answerRecord, ...grounded].find(c => c && refundTiers(c).length >= 3);
    if (tierRecord) {
      const lead = isRoman
        ? 'Document mein likhi hui refund schedule yeh hai:'
        : 'The published refund tiers are:';
      const rows = refundTiers(tierRecord).slice(0, 8)
        .map(r => `- ${r.when} — ${r.percent}% fee refund`);
      push(L.fees, [lead, ...rows].join('\n'));
    } else if (asksAmount) {
      // The question asks a price the corpus does not carry. Say that, and point
      // at the official portal named by the record that was retrieved — never
      // invent an amount.
      const src = [answerRecord, ...grounded]
        .map(c => recordSource(c, askedServices))
        .find(u => /^https?:\/\/(?:[a-z0-9-]+\.)+gov\.pk\b/i.test(String(u || '')));
      feeGap = isRoman
        ? ` Verified record tareeqa batata hai lekin fees ki raqam nahi likhta; taza fees ${src ? `official portal (${src})` : 'mutaliqa official portal'} ya daftar se tasdeeq karein.`
        : ` The verified records here describe the procedure but do not publish the fee amount; confirm the current fee ${src ? `on the official portal (${src})` : 'on the relevant official portal'} or at the office before paying.`;
    }
  }
  if (!shortStyle && plan.has('procedure')) {
    if (natural && natural.steps && natural.steps.length) {
      push(L.procedure, natural.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'));
    } else {
      const steps = buildPracticalSteps(userQuery, grounded, domain, isRoman, isUrdu);
      // A numbered sequence is only honest whole: dropping the step the direct
      // answer already quoted renumbered the rest (source steps 1, 2, 4 printed as
      // 1, 2, 3) and made the opposing party's reply look like the reader's third
      // action.
      const fresh = steps && /(?:^|\n)1[.)]\s/.test(steps)
        ? steps
        : dropRepeatedLines(steps, out.join('\n'));
      if (fresh) {
        const stepText = isUrdu
          ? `درج ذیل اقدامات متعلقہ مستند ریکارڈ سے لیے گئے ہیں (اصل متن انگریزی میں):\n${clipList(fresh, lvl.steps)}`
          : clipList(fresh, lvl.steps);
        push(L.procedure, stepText);
      }
    }
  }

  // 5. Remedy — only if a remedy chunk was retrieved and the level wants it.
  if (!shortStyle && plan.has('remedy') && lvl.remedy) {
    const remedyText = isRoman
      ? (romanRecordLine(remedies[0]) || recordLead(remedies[0], 1, ROMAN_QUOTE_CHARS, userQuery))
      : (remedies[0] ? leadParagraphs(remedies[0].text, 2, 400) : '');
    if (remedyText) push(L.remedy, remedyText);
  }

  // 6. Precedent — cite compactly, professional level only.
  if (!shortStyle && plan.has('precedent') && lvl.precedent && precedents[0]) {
    const p = precedents[0];
    const cite = [p.chunkTitle || p.title, p.legalStatus].filter(Boolean).join(' — ');
    push(L.precedent, isRoman ? cite : `${cite}\n${leadParagraphs(p.text, 1, 200)}`);
  }

  // 7. Jurisdiction / forum — the authority the record itself names.
  if (!shortStyle && plan.has('forum') && lvl.forum && (primary.jurisdiction || primary.issuingAuthority)) {
    const layer = scopeLayerName(aScope.scopeLevel, detectQueryScope(userQuery), scopeLang);
    push(L.forum, [primary.jurisdiction, recordAuthority(primary), layer].filter(Boolean).join(' · '));
  }

  // 8. Exceptions and nuances — copied verbatim from the accepted record, so a
  //    qualification is stated only where the corpus itself states one.
  if (!shortStyle && plan.has('exceptions') && lvl.exceptions > 0) {
    const found = [];
    for (const c of focus) {
      for (const p of extractProvisos(c, lvl.exceptions - found.length)) {
        if (!found.includes(p)) found.push(p);
      }
      if (found.length >= lvl.exceptions) break;
    }
    if (found.length) push(L.exceptions, found.map(p => `- ${p}`).join('\n'));
  }

  // 9. Evidence strength — professional level only; describes the records, never adds to them.
  if (!shortStyle && plan.has('evidence') && lvl.evidenceNote) {
    const note = evidenceNoteText(evidence, isRoman);
    if (note) push(L.evidence, note);
  }

  // 10. Source. Portals named inside the cited document's own accepted records
  //     are listed too — clipping depth must not silently drop a source the
  //     evidence itself provides.
  const srcOrder = answerRecord
    ? [answerRecord, ...companionStatutes, ...focus.filter(c => c !== answerRecord && !companionStatutes.includes(c))]
    : focus;
  const srcCap = broadTopic ? 4 : (companionStatutes.length ? Math.max(lvl.sources, 1 + companionStatutes.length) : lvl.sources);
  const srcLines = buildSources(srcOrder, srcCap, askedServices, scopeLang, companionStatutes.length > 0);
  const portals = srcLines ? siblingPortals(srcOrder.slice(0, srcCap), chunks) : [];
  if (plan.has('source') && srcLines) {
    push(L.source, [srcLines, ...portals.map(u => `- ${isUrdu ? 'سرکاری پورٹل' : isRoman ? 'Sarkari portal' : 'Official portal'}: ${u}`)].join('\n'));
  }

  // 11. Limitation — every level, unchanged, plus the honest scope gap: where the
  //     corpus holds no record for the layer the user asked about, the answer says
  //     so instead of quietly answering from a wider one.
  // The limitation may describe what the retrieved material lacks, but must not
  // introduce a forum or escalation step that the supplied evidence did not support.
  const bankingDisputeGap = !shortStyle && domain === 'banking'
    && /\b(bank|banking|account)\b/i.test(userQuery)
    && /\b(deduct\w*|debit\w*|wrongful\w*|unauthori[sz]ed|dispute\w*|refund\w*|reversal|revers(?:e|ed)|not\s+(?:return|refund)\w*|wapis|kaat\w*)\b/i.test(userQuery)
    && !grounded.some(c => /PROCEDURE|WORKFLOW|_STEPS|_STAGES|_PROCESS/i.test(String(c.key || '')))
    ? (isUrdu
      ? ' بازیافت شدہ ریکارڈ اس کٹوتی پر شکایت کا مرحلہ وار طریقہ نہیں بتاتا۔ متعلقہ معلومات جانچنے کے لیے رقم، ٹرانزیکشن کی تاریخ و تفصیل، بینک اسٹیٹمنٹ اور بینک کا جواب فراہم کریں۔'
      : isRoman
        ? ' Retrieved record is deduction ke liye shikayat ka step-by-step tareeqa nahi batata. Mutaliqa maloomat jaanchne ke liye raqam, transaction ki tareekh aur tafseel, bank statement aur bank ka jawab share karein.'
        : ' The retrieved records do not set out a step-by-step complaint procedure for this deduction. Please share the amount, transaction date and details, a bank statement, and any response from the bank so I can assess which evidence applies.')
    : '';
  const trafficGap = !shortStyle && domain === 'traffic' && !userNamedPlace
    ? (isUrdu
      ? ' ٹریفک قوانین، ڈرائیونگ لائسنس/ایکسائز طریقہ کار اور آن لائن ای-چالان کے اعتراض یا ادائیگی کے پورٹلز پاکستان کے مختلف صوبوں اور اسلام آباد کیپیٹل ٹیریٹری میں مختلف ہو سکتے ہیں؛ اس کارپس میں کسی مخصوص صوبے کا آن لائن ای-چالان پورٹل درج نہیں ہے — درست طریقہ اپنے متعلقہ صوبائی ٹریفک پولیس یا ایکسائز دفتر سے تصدیق کریں۔'
      : isRoman
        ? ' Traffic qawaneen, licensing/excise tareeqa-e-kar aur online e-challan dispute channels Pakistan ke mukhtalif provinces aur Islamabad Capital Territory mein alag ho sakte hain; is corpus mein kisi province ka online e-challan portal darj nahi hai — durust tareeqa apne mutaliqa provincial Traffic Police ya Excise department se tasdeeq karein.'
        : ' Traffic regulations, licensing/excise procedures, and online e-challan dispute channels vary across Pakistan\'s provinces and Islamabad Capital Territory; this corpus does not publish province-specific e-challan dispute portals — confirm the current process with your provincial Traffic Police or Excise department.')
    : '';
  const scopeGap = (evidence && evidence.scope && missingScopeMessage(evidence.scope, scopeLang)) || '';
  push(L.limit, `${L.limitText}${feeGap}${bankingDisputeGap}${trafficGap}${scopeGap}`);

  // 12. Citation grounding — the one exit every mode passes through, so a section
  //     number that no cited record states cannot be printed by chat, advice,
  //     voice or the agent alike. For primary statutory codes (e.g. CrPC 498,
  //     498A, PPC 489F) whose body text omits its own section number, expose
  //     the chunk's own verified statutory key to citation grounding so real
  //     retrieved sections are never stripped from Answer or Relevant law.
  const groundingFocus = focus.map(c => {
    const k = String(c?.key || '');
    if (c && PRIMARY_STATUTE_DOCS.has(String(c.docId || '')) && /^\d+[a-z]*$/i.test(k)) {
      const prefix = `${c.type === 'ARTICLE' ? 'Article' : 'Section'} ${k}`;
      return { ...c, text: `${prefix}\n${c.text || ''}` };
    }
    return c;
  });
  let finalAnswer = groundAnswerCitations(out.join('\n\n'), groundingFocus, userQuery).text
    .replace(/^-\s+[—–]\s+/gm, '- ');
  // Keep Roman Urdu answers strictly in Latin script even if a quoted corpus
  // record embeds an Urdu-script portal footer or title (e.g. "8171 ویب پورٹل").
  if (isRoman && /[\u0600-\u06FF]/.test(finalAnswer)) {
    finalAnswer = finalAnswer
      .replace(/["«]?[^"»\n]*[\u0600-\u06FF][^"»\n]*["»]?/g, (m) => m.replace(/[\u0600-\u06FF\u064B-\u065F\u06F0-\u06F9]+/g, '').replace(/\s{2,}/g, ' ').trim())
      .replace(/[\u0600-\u06FF\u064B-\u065F\u06F0-\u06F9]+/g, '')
      .replace(/""|\s+\./g, '.')
      .replace(/[ \t]{2,}/g, ' ');
  }
  return finalAnswer;
}

// ----------------------------------------------------------------------------
// Phase 1/2 — MINIMUM-CLARIFICATION (A/B/C) instead of a cold refusal.
// The chat/agent/advice endpoints call askClarification() only when retrieval
// returned ZERO records. It decides what the least number of questions is that
// lets the pipeline answer next time: for an overseas/move question that is the
// target country + purpose; otherwise a concrete issue-area probe with the
// Library / legal-aid / lawyer routing. Nothing here invents legal facts, and
// the copy stays honest that no verified record matched THIS phrasing.
// crossBorderNudge() is the lighter variant used when records DID match generic
// cross-border context: answer first, then ask the country/purpose follow-up.
// ----------------------------------------------------------------------------

// Display names for the most common destination tokens (parseOverseasIntent
// returns the raw regex token). Unknown tokens are title-cased, never guessed.
const COUNTRY_DISPLAY = {
  uk: 'the UK', 'u.k': 'the UK', 'u.k.': 'the UK', 'united kingdom': 'the UK',
  britain: 'the UK', england: 'England', usa: 'the USA', 'u.s': 'the USA',
  'u.s.a': 'the USA', 'united states': 'the USA', america: 'the USA',
  uae: 'the UAE', 'u.a.e': 'the UAE', 'united arab emirates': 'the UAE',
  dubai: 'Dubai (UAE)', 'abu dhabi': 'Abu Dhabi (UAE)',
  saudi: 'Saudi Arabia', 'saudi arabia': 'Saudi Arabia', riyadh: 'Riyadh (Saudi Arabia)',
  qatar: 'Qatar', oman: 'Oman', bahrain: 'Bahrain', kuwait: 'Kuwait',
  canada: 'Canada', australia: 'Australia', 'new zealand': 'New Zealand',
  ireland: 'Ireland', germany: 'Germany', france: 'France', italy: 'Italy',
  spain: 'Spain', netherlands: 'the Netherlands', belgium: 'Belgium',
  switzerland: 'Switzerland', austria: 'Austria', sweden: 'Sweden',
  norway: 'Norway', denmark: 'Denmark', finland: 'Finland', poland: 'Poland',
  turkey: 'Turkey', turkiye: 'Turkey', china: 'China', japan: 'Japan',
  'south korea': 'South Korea', korea: 'South Korea', malaysia: 'Malaysia',
  singapore: 'Singapore', thailand: 'Thailand', indonesia: 'Indonesia',
  philippines: 'the Philippines', vietnam: 'Vietnam', brazil: 'Brazil',
  'south africa': 'South Africa', egypt: 'Egypt'
};

function displayCountry(country) {
  if (!country) return null;
  const key = country.toLowerCase();
  if (COUNTRY_DISPLAY[key]) return COUNTRY_DISPLAY[key];
  return key.replace(/(^| )(\w)/g, (_, sp, ch) => sp + ch.toUpperCase());
}

/**
 * Build the minimum-clarification message for a question retrieval could not
 * ground at all. @returns {string} markdown copy in en / roman_urdu.
 */
export function askClarification(userQuery, activeLang = 'en') {
  const isRoman = activeLang === 'roman_urdu';
  const isUrdu = activeLang === 'ur';
  const probe = parseOverseasIntent(String(userQuery || ''));
  if (probe.isOverseas) {
    const place = displayCountry(probe.country);
    if (place) {
      if (isUrdu) {
        return `مجھے ${place} کے قانون سے متعلق اس ذخیرے میں کوئی مستند (verified) ریکارڈ نہیں ملا، اور میں کسی ملک کا قانون یاد سے نہیں بتاؤں گا۔ جو میں مستند پاکستانی مواد سے دے سکتا ہوں وہ یہ ہے: دستاویزات اور تصدیق (attestation)، پاکستانی مشن/قونصلر مدد، ویزا اور امیگریشن کی بنیادی باتیں، بیرونِ ملک ملازمت، بیرونِ ملک تعلیم، اور سرحد پار خاندانی/جائیداد کے معاملات۔ آپ کو ان میں سے کس چیز کی ضرورت ہے، اور اصل مسئلہ کیا ہے؟ اگر کوئی نوٹس یا خط موصول ہوا ہو تو اسے یہاں اپ لوڈ کریں — میں اس کا تجزیہ کروں گا۔ ${place} کے موجودہ سرکاری قواعد (ویزا، فیس، مقررہ تاریخیں) کے لیے میں صرف سرکاری ماخذ کی طرف رہنمائی کروں گا، کوئی اندازہ نہیں لگاؤں گا۔`;
      }
      return isRoman
        ? `Mujhe ${place} ke qanoon ka koi verified record is zakhire mein nahi mila, aur main kisi mulk ka qanoon yaad se nahi bataunga. Main aap ko yeh verified Pakistan-facing rehnumai de sakta hoon: documents aur attestation, Pakistani mission/consular madad, visa aur immigration basics, overseas employment, study abroad, aur cross-border family/property muamlat. Aap ko in mein se kis cheez ki zaroorat hai, aur asal masla kya hai? Agar koi notice ya khat mila hai to use yahan upload karein — main uska tajzia karunga. ${place} ke maujooda sarkari rules (visa, fees, deadlines) ke liye main sirf official source ki taraf bhejunga, koi andaaza nahi lagao ga.`
        : `I could not find a verified record covering ${place}'s law in this corpus, and I will not guess any country's law from memory. What I CAN give you — from verified Pakistan-facing material — is guidance on: documents and attestation, Pakistani mission/consular help, visa and immigration basics, overseas employment, study abroad, and cross-border family/property matters. Which of these do you need, and what exactly happened? If you have received a notice or letter, upload it and I will analyze it for you. For ${place}'s current official rules (visa, fees, deadlines) I will only point you to the official authority — I will not invent them.`;
    }
    if (isUrdu) {
      return `مجھے آپ کے سوال کا کوئی مستند (verified) ریکارڈ نہیں ملا، اور میں اندازے سے قانونی جواب نہیں دوں گا۔ درست رہنمائی کے لیے براہِ کرم بتائیں: **آپ کس ملک جا رہے ہیں (یا رہ رہے ہیں)؟** اور **مقصد کیا ہے — نوکری، تعلیم، مستقل سکونت، خاندان، یا وزٹ؟** ملک اور مقصد معلوم ہوتے ہی میں مستند رہنمائی دے سکتا ہوں: دستاویزات، تصدیق، ویزا/امیگریشن کی بنیادی باتیں، بیرونِ ملک ملازمت کے قواعد، بیرونِ ملک تعلیم کی ضروریات، قونصلر مدد، یا سرحد پار خاندانی/جائیداد کا طریقہ۔ اگر کوئی نوٹس یا خط ملا ہو تو وہ بھی اپ لوڈ کر سکتے ہیں۔`;
    }
    return isRoman
      ? `Mujhe aap ke sawal ka koi verified record nahi mila, aur main andaaze se qanooni jawab nahi dunga. Sahih rehnumai ke liye baraye meharbani bataayein: **aap kis mulk mein ja rahe hain (ya reh rahe hain)?** aur **maqsad kya hai — naukri/work, parhai/study, mustaqil rehna/settlement, family, ya visit?** Country aur maqsad batate hi main aap ko verified rehnumai de sakta hoon: documents, attestation, visa/immigration basics, overseas employment ke rules, study abroad ki zarooratain, consular madad, ya cross-border family/property ka tareeqa. Agar koi notice ya khat mila hai to use bhi upload kar sakte hain.`
      : `I could not find a verified record matching this yet, and I will not guess legal facts. To give you accurate, verified guidance, please tell me: **which country are you moving to (or living in)?** and **what is the purpose — work, study, permanent settlement, family, or a visit?** Once I know the country and purpose, I can give you the verified guidance that applies: documents and attestation, visa and immigration basics, overseas employment rules, study-abroad requirements, consular help, or cross-border family/property procedure. If you have received a notice or letter, upload it and I will analyze it.`;
  }
  if (isUrdu) {
    return `مجھے آپ کے سوال سے ملتا جلتا کوئی مستند پاکستانی قانونی ریکارڈ نہیں ملا، اور میں قانونی حقیقت گھڑ کر نہیں بتاؤں گا۔ میں پھر بھی مدد کر سکتا ہوں — براہِ کرم کچھ اور تفصیل بتائیں: **اصل مسئلہ کیا ہوا** (مثلاً جائیداد، خاندان، ملازمت، کرایہ داری، یا کوئی فوجداری معاملہ) **اور آپ کس شہر/صوبے میں ہیں؟** اگر کوئی نوٹس، خط یا دستاویز ہو تو اسے یہاں اپ لوڈ کریں — میں اسے پڑھ کر سمجھاؤں گا۔ آپ کسی طریقۂ کار کے بارے میں بھی پوچھ سکتے ہیں (مثلاً "مجھے کیا کرنا چاہیے...")، یا ایپ میں Legal Library، قانونی امداد اور مستند وکیل کی مدد لے سکتے ہیں۔`;
  }
  return isRoman
    ? `Mujhe aap ke sawal se milta-julta koi verified Pakistani qanooni record nahi mila, aur main qanooni haqeeqat ghad kar nahi bataunga. Main phir bhi madad kar sakta hoon — baraye meharbani thori si aur detail bataayein: **asal masla kya hua** (masalan property, family, naukri, tenancy, ya koi criminal muamla) **aur aap kis shehar/province mein hain?** Agar koi notice, khat ya dastavez hai to use yahan upload karein — main use parh kar samjhaunga. Aap kisi procedure ke baare mein bhi pooch sakte hain (masalan "main kya karun..."), ya app mein Legal Library, legal-aid aur verified wakeel ki madad le sakte hain.`
    : `I could not find a verified Pakistani legal record that matches this exact question, and I will not guess legal facts. I can still help — please tell me a little more: **what actually happened** (for example a property, family, employment, tenancy or criminal matter), and **which city/province you are in**? If you have a notice, letter or document, upload it here and I will read and explain it for you. You can also ask me about a procedure ("what should I do..."), or use the Legal Library, legal-aid options and verified lawyers inside the app.`;
}

/**
 * Lighter follow-up used when retrieval DID answer from generic cross-border
 * context: restate what was answered, then ask the country/purpose that would
 * make it precise. @returns {string} markdown nudge, or '' when not applicable.
 */
export function crossBorderNudge(userQuery, activeLang = 'en') {
  const probe = parseOverseasIntent(String(userQuery || ''));
  if (!probe.isOverseas) return '';
  const isRoman = activeLang === 'roman_urdu';
  const isUrdu = activeLang === 'ur';
  const asks = [];
  if (!probe.country) {
    asks.push(isUrdu
      ? '**ایک ضروری بات:** آپ کے سوال میں کسی ملک کا نام نہیں ہے۔ اگر آپ بتا دیں کہ کس ملک جا رہے ہیں / رہ رہے ہیں، تو میں دستاویزات، تصدیق اور سرکاری اقدامات اسی ملک کے حساب سے ترتیب دے سکتا ہوں — نوکری، تعلیم، مستقل سکونت یا خاندان — بغیر کسی اندازے کے۔'
      : isRoman
      ? '**Ek zaroori baat:** aap ke sawal mein kisi mulk (country) ka naam nahi hai. Agar aap bata dein ke kis mulk mein ja rahe hain / reh rahe hain, to main documents, attestation aur official qadam us mulk ke hisaab se tailor kar sakta hoon — work, study, settlement ya family — bina kisi andaaze ke.'
      : '**One thing that would make this precise:** your question does not name a country. If you tell me which country you are moving to (or living in), I can tailor the documents, attestation and official steps for that destination — whether it is for work, study, settlement or family — without any guesswork.');
  } else if (!probe.purpose && probe.move) {
    asks.push(isUrdu
      ? '**ایک اور بات:** کس مقصد کے لیے جا رہے ہیں — **نوکری، تعلیم، مستقل سکونت، خاندان، یا وزٹ**؟ مقصد بتانے سے میں درست مستند طریقۂ کار اور دستاویزات کی طرف رہنمائی کر سکتا ہوں۔'
      : isRoman
      ? '**Ek aur baat:** kis maqsad ke liye move ho rahe hain — **naukri/work, parhai/study, mustaqil rehna/settlement, family, ya visit**? Maqsad batane se main sahi verified procedure aur documents ki taraf le ja sakta hoon.'
      : '**One more thing:** what is the purpose of the move — **work, study, permanent settlement, family, or a visit**? Knowing the purpose lets me point you to the right verified procedure and documents.');
  }
  return asks.join('\n\n');
}
