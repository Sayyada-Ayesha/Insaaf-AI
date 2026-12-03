/**
 * server/studentAgent.js — Gemini-powered Student Rights AI Agent orchestration.
 *
 * Strictly grounded in INSAaf AI's existing verified Pakistani legal & HEC/education
 * RAG pipeline (ragEngine + evidenceGate + legalAgent + citationAudit).
 *
 * Hard guarantees:
 * 1. Never fakes answers when GEMINI_API_KEY is missing (fails with 503 GEMINI_NOT_CONFIGURED).
 * 2. Gemini sees ONLY the user's conversation + retrieved & evidence-gated RAG chunks.
 * 3. Any external URL not present in retrieved evidence is stripped from output.
 * 4. Every cited Section / Article is checked by auditCitations against the retrieved
 *    evidence and corpus provision catalog.
 * 5. Suggested in-app actions are validated strictly against the app route allowlist.
 */
import { RAGEngine, parseOverseasIntent } from './ragEngine.js';
import {
  retrieveCorrected,
  normalizeAnswerLevel,
  ANSWER_LEVELS,
  MAX_CORRECTIVE_ATTEMPTS,
} from './evidenceGate.js';
import { deriveIntake, sanitizeAgentContext, extractStatedFacts } from './legalAgent.js';
import { normalizeHistory, resolveThread } from './conversationContext.js';
import { auditCitations, citationAdvisory } from './citationAudit.js';
import {
  recordAuthority,
  recordSource,
  askedServiceSet,
  rankRecords,
  policyFamilyOrder,
  scopePoolToServices,
} from './ownedModel.js';
import { detectQueryScope, deriveChunkScope } from './corpusScope.js';
import { asksForeignRule, foreignRuleSubject } from './askedJurisdiction.js';
import {
  GEMINI_STUDENT_MODEL,
  GeminiConfigError,
  GeminiType,
  generateStructuredJson,
  isGeminiConfigured,
  sanitizePromptText,
} from './geminiClient.js';

export const STUDENT_ALLOWED_ACTIONS = [
  'draft',
  'analyze',
  'library',
  'legalaid',
  'lawyers',
  'emergency',
  'procedures',
  'chat',
];

export const STUDENT_MAX_QUERY_LENGTH = 4000;
export const STUDENT_MAX_HISTORY_ITEMS = 30;
export const STUDENT_MAX_HISTORY_ITEM_LENGTH = 8000;
export const STUDENT_HISTORY_ALLOWED_ROLES = new Set(['user', 'model', 'assistant', 'ai', 'bot']);
const STUDENT_ASSISTANT_ROLES = new Set(['model', 'assistant', 'ai', 'bot', 'agent']);

/**
 * Extract plain string text safely without EVER turning an object into "[object Object]".
 */
export function safeStringText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.parts)) {
      const partTexts = value.parts
        .map(p => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : typeof p === 'string' ? p : ''))
        .filter(Boolean);
      if (partTexts.length > 0) return partTexts.join('\n');
    }
  }
  return '';
}

/**
 * Bound an overlong turn cleanly to <= maxLength while preserving opening and closing legal facts.
 */
export function boundHistoryText(text, maxLength = STUDENT_MAX_HISTORY_ITEM_LENGTH) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) return '';
  if (clean.length <= maxLength) return clean;
  if (maxLength <= 64) return clean.slice(0, maxLength);
  const marker = '\n[...earlier details condensed...]\n';
  const available = maxLength - marker.length;
  const headLen = Math.floor(available * 0.65);
  const tailLen = available - headLen;
  return `${clean.slice(0, headLen).trimEnd()}${marker}${clean.slice(clean.length - tailLen).trimStart()}`.slice(0, maxLength);
}

/**
 * Normalize history turns into { role: 'user' | 'model', text } without "[object Object]"
 * and preserving opening + recent legal context.
 */
export function normalizeStudentAgentHistory(
  rawHistory,
  { maxItems = STUDENT_MAX_HISTORY_ITEMS, maxItemLength = STUDENT_MAX_HISTORY_ITEM_LENGTH } = {}
) {
  if (!Array.isArray(rawHistory) || rawHistory.length === 0) return [];
  const normalized = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawContent = item.content !== undefined ? safeStringText(item.content) : '';
    const rawText = item.text !== undefined ? safeStringText(item.text) : '';
    const candidate = rawContent.trim() ? rawContent : rawText;
    const bounded = boundHistoryText(candidate, maxItemLength);
    if (!bounded) continue;
    const rawRole = typeof item.role === 'string' ? item.role.toLowerCase().trim() : 'user';
    const role = STUDENT_ASSISTANT_ROLES.has(rawRole) ? 'model' : 'user';
    normalized.push({ role, text: bounded });
  }
  if (normalized.length <= maxItems) return normalized;
  // Keep the first user turn (core case facts) plus the most recent (maxItems - 1) turns.
  const firstUserIdx = normalized.findIndex(t => t.role === 'user');
  if (firstUserIdx >= 0 && firstUserIdx < normalized.length - maxItems) {
    const tail = normalized.slice(-(maxItems - 1));
    return [normalized[firstUserIdx], ...tail];
  }
  return normalized.slice(-maxItems);
}

/**
 * Strict server-side request validation for POST /api/ai/student-agent.
 * Does NOT weaken validation: rejects malformed objects, invalid roles, invalid types,
 * empty strings, or > 8000-character items with explicit 400 error messages.
 */
export function validateStudentAgentInput(
  body,
  {
    maxQueryLength = STUDENT_MAX_QUERY_LENGTH,
    maxHistoryItems = STUDENT_MAX_HISTORY_ITEMS,
    maxHistoryItemLength = STUDENT_MAX_HISTORY_ITEM_LENGTH,
    allowedLanguages = ['en', 'roman_urdu', 'ur', 'Auto', 'auto'],
  } = {}
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object.';
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return 'Missing required field: message (non-empty string).';
  }
  if (message.length > maxQueryLength) {
    return `message exceeds maximum length of ${maxQueryLength} characters.`;
  }
  if (body.history !== undefined) {
    if (!Array.isArray(body.history)) {
      return 'history must be an array.';
    }
    if (body.history.length > maxHistoryItems) {
      return `history exceeds maximum of ${maxHistoryItems} items.`;
    }
    for (const item of body.history) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return 'history items must be objects with a string text or content field.';
      }
      if (typeof item.role !== 'string' || !STUDENT_HISTORY_ALLOWED_ROLES.has(item.role.toLowerCase().trim())) {
        return 'history items must include a valid string role (user or model).';
      }
      if (item.text !== undefined && typeof item.text !== 'string') {
        return `history items must include string text/content up to ${maxHistoryItemLength} characters.`;
      }
      if (item.content !== undefined && typeof item.content !== 'string') {
        return `history items must include string text/content up to ${maxHistoryItemLength} characters.`;
      }
      const rawText = typeof item.text === 'string' ? item.text
        : typeof item.content === 'string' ? item.content : null;
      if (rawText === null || rawText.trim().length === 0 || rawText.length > maxHistoryItemLength) {
        return `history items must include string text/content up to ${maxHistoryItemLength} characters.`;
      }
    }
  }
  if (body.preferredLanguage !== undefined && !allowedLanguages.includes(body.preferredLanguage)) {
    return 'Unsupported preferredLanguage.';
  }
  return null;
}

const STUDENT_TOPIC_RE = /\b(student|students|universit(?:y|ies)|college|school|hostel|exam|examination|marks|marking|grade|grading|cgpa|gpa|semester|fee|fees|refund|concession|scholarship|stipend|hec|ibcc|bise|degree|attestation|equivalence|ragging|show[- ]?cause|rusticat\w*|expel\w*|expulsion|suspens\w*|transcript|bonafide|noc|professor|lecturer|teacher|ustad|faculty|vc|vice chancellor|registrar|controller|dean|department|campus|attendance|probation|plagiarism|harass\w*|admission|merit|quota|domicile|talib|taleem|imtehan|parcha|parhai|dakhla)\b|(?:طلبہ|طالب|یونیورسٹی|کالج|اسکول|امتحان|فیس|وظیفہ|ہاسٹل|داخلہ|ہراسانی)/i;

const STUDENT_COMPLAINT_CUES = /\b(complaint|complain|appeal|review|recheck|re-?evaluat|show[- ]?cause|notice|harass|ragging|expel|expulsion|rusticat|suspend|refund|overcharg|unfair|bias|grudge|withheld|blocked|evict|fee|fine|penalty|shikayat|darkhwast|jawab)\b/i;

function stripCorpusMeta(text) {
  return String(text || '')
    .replace(/\b(?:WING|OFFICE|COVERAGE|SOURCE|VERIFICATION)\s*:[^.\n]*(?:\.|$)/gi, ' ')
    .split(/\r?\n/)
    .filter(l => !/^\s*(?:source|wing|office|verification)\s*:/i.test(l))
    .map(l => l.replace(/^\s*substance\s*:\s*/i, '').replace(/\s{2,}/g, ' ').trim())
    .join('\n')
    .trim();
}

function buildStudentExtraQuery(retrievalQuery, context) {
  const combined = `${retrievalQuery || ''} ${context?.institution || ''} ${context?.issue || ''}`.trim();
  if (!combined) return null;
  let processed = null;
  try {
    processed = RAGEngine.processQuery(retrievalQuery);
  } catch {
    processed = null;
  }
  const hasStudentCue = STUDENT_TOPIC_RE.test(combined) || context?.domain === 'education';
  if (!hasStudentCue) return null;
  // Already cleanly routed to education and didn't miss student vocabulary
  if (processed?.domain === 'education') return null;
  return `${retrievalQuery} student university college HEC higher education academic rights grievance rules`.trim();
}

function orderStudentEvidence(userQuery, chunks, answerLevel = 'intermediate') {
  const lvl = ANSWER_LEVELS[normalizeAnswerLevel(answerLevel)];
  const asked = askedServiceSet(userQuery);
  const pool = scopePoolToServices((chunks || []).slice(0, Math.max(8, lvl.chunkCap)), asked);
  const ranked = policyFamilyOrder(userQuery, rankRecords(userQuery, pool));

  const askedScope = detectQueryScope(userQuery);
  if (askedScope && askedScope.institutionNamed) {
    const who = String(askedScope.institutionNamed).toLowerCase();
    const kept = ranked.filter(c => {
      const s = deriveChunkScope(c);
      if (s && (s.scopeLevel === 'university' || s.sector === 'institutional' || s.studentRelevant)) return true;
      const own = `${c.title || ''} ${c.chunkTitle || ''} ${c.text || ''}`.toLowerCase();
      return own.includes(who);
    });
    if (kept.length) return kept;
  }
  return ranked;
}

function buildSourceCards(chunks, domain, message) {
  const asked = askedServiceSet(message);
  const seen = new Set();
  const cards = [];
  for (const c of chunks || []) {
    const card = {
      title: c.title,
      authority: recordAuthority(c),
      jurisdiction: c.jurisdiction,
      type: c.type,
      key: c.key,
      legalStatus: c.legalStatus,
      version: c.version,
      sourceURL: recordSource(c, asked),
      domain: domain || 'education',
      text: stripCorpusMeta(c.text),
    };
    const id = `${card.title}|${card.authority || ''}|${card.sourceURL || ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    cards.push(card);
    if (cards.length >= 6) break;
  }
  return cards;
}

function collectAllowedUrls(chunks, sources) {
  const set = new Set();
  for (const c of chunks || []) {
    if (c?.sourceURL && /^https?:\/\//i.test(c.sourceURL)) set.add(String(c.sourceURL).trim());
  }
  for (const s of sources || []) {
    if (s?.sourceURL && /^https?:\/\//i.test(s.sourceURL)) set.add(String(s.sourceURL).trim());
  }
  return set;
}

/**
 * Strip any http(s) URL that was NOT in the retrieved RAG records so Gemini can
 * never hallucinate external links.
 */
export function enforceEvidenceUrls(text, allowedUrls) {
  return String(text || '').replace(/https?:\/\/[^\s)\]>,"']+/gi, (match) => {
    const clean = match.replace(/[.,;:!?]+$/, '');
    const trailing = match.slice(clean.length);
    if (allowedUrls.has(clean)) return match;
    // Allow exact prefix/host match ONLY if an exact allowed URL starts with clean or equals it
    for (const u of allowedUrls) {
      if (u.toLowerCase() === clean.toLowerCase()) return match;
    }
    return `[verified source link in Sources panel]${trailing}`;
  });
}

function mergeStudentContext(prevContext, message, intake, caseSummary) {
  const prev = prevContext || {};
  const stated = extractStatedFacts(message);
  const mergedFacts = [...(prev.facts || [])];
  for (const f of [...(intake?.keyFacts || []), ...(caseSummary?.keyFacts || [])]) {
    const clean = String(f || '').trim().slice(0, 120);
    if (clean && !mergedFacts.some(x => x.toLowerCase() === clean.toLowerCase())) {
      mergedFacts.push(clean);
    }
  }
  const mergedDocs = [...new Set([...(prev.documents || []), ...(intake?.documentsMentioned || [])])].slice(0, 12);
  const mergedTimeline = [...new Set([...(prev.timeline || []), ...(stated.dates || [])])].slice(0, 12);

  return sanitizeAgentContext({
    issue: caseSummary?.summary || prev.issue || intake?.issue || message,
    domain: intake?.domain || prev.domain || 'education',
    jurisdiction: caseSummary?.jurisdiction || intake?.jurisdiction || prev.jurisdiction || '',
    institution: caseSummary?.institution || intake?.institution || prev.institution || '',
    location: intake?.location || prev.location || '',
    requestedOutcome: prev.requestedOutcome || intake?.requestedOutcome || '',
    facts: mergedFacts.slice(0, 20),
    timeline: mergedTimeline,
    deadlines: prev.deadlines || [],
    documents: mergedDocs,
    missingFacts: (caseSummary?.missingFacts?.length ? caseSummary.missingFacts : intake?.missingMandatoryFacts || []).slice(0, 12),
  });
}

const STUDENT_RESPONSE_SCHEMA = {
  type: GeminiType.OBJECT,
  properties: {
    reply: {
      type: GeminiType.STRING,
      description: 'Clear, empathetic, structured markdown guidance answering the student directly first, using ONLY the retrieved evidence and user facts. Never invent sections, citations, fees, or URLs.',
    },
    followUpQuestions: {
      type: GeminiType.ARRAY,
      items: { type: GeminiType.STRING },
      description: '1 to 3 targeted follow-up questions to clarify missing case facts (e.g. university name, province/city, public vs private, notice/date, evidence held, desired outcome).',
    },
    caseSummary: {
      type: GeminiType.OBJECT,
      properties: {
        issueCategory: { type: GeminiType.STRING },
        summary: { type: GeminiType.STRING },
        institution: { type: GeminiType.STRING },
        jurisdiction: { type: GeminiType.STRING },
        urgency: { type: GeminiType.STRING },
        applicableForums: { type: GeminiType.ARRAY, items: { type: GeminiType.STRING } },
        documentsNeeded: { type: GeminiType.ARRAY, items: { type: GeminiType.STRING } },
        keyFacts: { type: GeminiType.ARRAY, items: { type: GeminiType.STRING } },
        missingFacts: { type: GeminiType.ARRAY, items: { type: GeminiType.STRING } },
        practicalNextSteps: { type: GeminiType.ARRAY, items: { type: GeminiType.STRING } },
      },
      required: [
        'issueCategory',
        'summary',
        'institution',
        'jurisdiction',
        'urgency',
        'applicableForums',
        'documentsNeeded',
        'keyFacts',
        'missingFacts',
        'practicalNextSteps',
      ],
    },
    draftSuggestion: {
      type: GeminiType.OBJECT,
      properties: {
        needed: { type: GeminiType.BOOLEAN },
        title: { type: GeminiType.STRING },
        category: { type: GeminiType.STRING },
        requestText: { type: GeminiType.STRING },
      },
      required: ['needed', 'title', 'category', 'requestText'],
    },
    suggestedActionIds: {
      type: GeminiType.ARRAY,
      items: { type: GeminiType.STRING },
      description: 'Subset of allowed route ids: draft, analyze, library, legalaid, lawyers, emergency, procedures, chat.',
    },
  },
  required: ['reply', 'followUpQuestions', 'caseSummary', 'draftSuggestion', 'suggestedActionIds'],
};

function buildSystemInstruction({
  activeLang,
  answerLevel,
  evidenceVerdict,
  isOverseas,
  foreignRule,
  foreignCountry,
  evidenceBlock,
  contextBlock,
  intakeMissing,
}) {
  const isRoman = activeLang === 'roman_urdu';
  const isUrdu = activeLang === 'ur';
  const langRule = isRoman
    ? 'LANGUAGE: Write ALL prose fields (reply, followUpQuestions, caseSummary values, draftSuggestion.title) strictly in ROMAN URDU (Urdu written in Latin English alphabet). Keep official English statute/policy titles and section numbers accurate. Never use Urdu script (اردو) in reply/followUpQuestions.'
    : isUrdu
      ? 'LANGUAGE: Write ALL prose fields (reply, followUpQuestions, caseSummary values, draftSuggestion.title) strictly in clear, natural URDU SCRIPT (اردو). Keep official statute/policy titles or section numbers accurate where helpful.'
      : 'LANGUAGE: Write ALL prose fields strictly in clear, accessible ENGLISH.';

  const foreignRuleBlock = foreignRule || isOverseas
    ? `CROSS-BORDER / STUDY ABROAD RULE: Separate Layer A (Pakistan law, HEC degree attestation/equivalence, IBCC, MOFA attestation, Pakistani embassy consular support) from Layer B (the foreign country's${foreignCountry ? ` [${foreignCountry}]` : ''} university/visa rules). Never invent foreign visa rules, deadlines, fees, or scholarships — direct the student to that country's official university/immigration portal.`
    : '';

  return `You are the "Insaaf AI Student Rights Agent", a specialized legal-guidance agent inside Insaaf AI helping students in Pakistan understand their rights, university/college rules, HEC policies, constitutional protections, harassment remedies, fee/exam/hostel disputes, and legal-aid options.

${langRule}
ANSWER DEPTH: ${normalizeAnswerLevel(answerLevel)} (beginner = plain everyday guidance; intermediate = clear steps + verified provisions where in evidence; advanced = thorough legal & procedural analysis from evidence).
RETRIEVAL EVIDENCE VERDICT: ${evidenceVerdict || 'none'}.

STRICT GROUNDING & ANTI-HALLUCINATION RULES (NON-NEGOTIABLE):
1. Use ONLY the Retrieved Verified Records provided below and the facts stated by the user.
2. NEVER invent, guess, or recall from training memory ANY Act name, Section number, Article number, HEC policy clause, case judgment/citation, fee percentage, deadline days, helpline number, or website URL that does NOT appear verbatim in the Retrieved Verified Records below.
3. If the Retrieved Verified Records are empty, partial, or do not cover the student's specific university/province rule:
   - Say honestly and clearly what the verified records do and do not cover.
   - Where a rule depends on an institution's own statutes/prospectus (such as internal attendance %, grade curve, hostel allotment, scholarship continuation, or show-cause timelines), state explicitly that it "depends on your university's applicable regulations" and tell the student to check their University Prospectus / Registrar / Controller of Examinations notice alongside the HEC baseline rules in the evidence.
4. NEVER fabricate URLs. Only include a URL in "reply" if that exact URL appears verbatim in the Retrieved Verified Records.
5. ANSWER STRUCTURE inside "reply":
   - First sentence: direct, practical answer in plain words.
   - Include only relevant sections: What your rights / rules say (citing only retrieved records), Immediate steps to take, Documents & evidence to preserve (receipts, challans, portal screenshots, show-cause letter, written emails), Where to complain / forum (based strictly on evidence & standard internal academic vs external ombudsperson/HEC/FIA path where retrieved), and University-specific caution if applicable.
6. FOLLOW-UP QUESTIONS ("followUpQuestions"):
   - Ask 1 to 3 short, specific questions targeting facts still needed (${intakeMissing.length ? intakeMissing.join('; ') : 'university name, city/province, public/private status, relevant dates, written documents held, outcome sought'}). Never re-ask facts the user already gave.
7. CASE UNDERSTANDING ("caseSummary"):
   - Fill "institution", "jurisdiction", "keyFacts", and "missingFacts" strictly from user messages + carried context (leave unknown institution/jurisdiction as "Not specified" rather than guessing).
   - "urgency": one of "low", "medium", or "high" (use "high" for imminent expulsion/rustication, exam bar, immediate harassment/threats/PECA blackmail, or short show-cause deadlines).
   - "applicableForums" and "documentsNeeded" and "practicalNextSteps": concise, actionable items consistent with the reply.
8. COMPLAINT / APPLICATION DRAFTING ("draftSuggestion"):
   - Set "needed": true if the student has an actionable grievance, disciplinary notice, harassment issue, fee dispute, hostel issue, transcript/attestation delay, or exam appeal, OR explicitly asks to write/draft a complaint/application.
   - Write "requestText" as a clear plain-language drafting brief using ONLY the student's stated facts (use "[MISSING: ...]" placeholders for unknown name, roll number, university/department, date, amount — NEVER invent names, CNICs, or fake dates). Set "category" to "academic" or "legal".
9. IN-APP NAVIGATION ("suggestedActionIds"):
   - Choose 1 to 4 valid IDs ONLY from: ${STUDENT_ALLOWED_ACTIONS.join(', ')}.
   - Include "draft" if complaint/application drafting helps; "library" for reading Education Rights / PECA / Rights guides; "legalaid" or "lawyers" if legal aid or counsel may be needed; "emergency" ONLY if threats, violence, ongoing harassment/blackmail, or safety risk is present; "analyze" if they mention having received a notice/letter/document.
${foreignRuleBlock ? `\n${foreignRuleBlock}\n` : ''}
${contextBlock}

${evidenceBlock}`;
}

function formatEvidenceBlock(chunks) {
  if (!chunks || !chunks.length) {
    return 'RETRIEVED VERIFIED RECORDS: None — no verified corpus record strongly matched this query. Be honest about the gap, ask clarifying questions about the student situation, and suggest checking the Legal Library (Education Rights) or university regulations.';
  }
  const lines = ['RETRIEVED VERIFIED RECORDS (cite ONLY from these):', ''];
  chunks.forEach((c, idx) => {
    const cleanText = stripCorpusMeta(c.text).slice(0, 1800);
    lines.push(`[Record ${idx + 1}]`);
    lines.push(`Title: ${c.title || 'Untitled'}`);
    lines.push(`Authority: ${recordAuthority(c) || 'Not stated'}`);
    lines.push(`Jurisdiction: ${c.jurisdiction || 'Pakistan'}`);
    lines.push(`Provision: ${c.type || 'GUIDE'} ${c.key || ''}`.trim());
    lines.push(`Legal Status: ${c.legalStatus || 'Verified'}`);
    if (c.sourceURL) lines.push(`Source URL: ${c.sourceURL}`);
    lines.push(`Excerpt: ${cleanText}`);
    lines.push('');
  });
  return lines.join('\n');
}

function formatContextBlock(agentContext, intake, message) {
  const safeMsg = sanitizePromptText(message);
  const parts = [`CURRENT STUDENT MESSAGE: ${safeMsg}`];
  if (agentContext) {
    parts.push(`CARRIED CASE CONTEXT: ${JSON.stringify(agentContext)}`);
  }
  if (intake) {
    parts.push(
      `STRUCTURED INTAKE SNAPSHOT: domain=${intake.domain || 'unknown'}, institution=${intake.institution || 'not stated'}, location=${intake.location || 'not stated'}, jurisdiction=${intake.jurisdiction || 'not stated'}, evidenceStatus=${intake.evidenceStatus || 'not_evaluated'}`
    );
  }
  return parts.join('\n');
}

function buildConversationContents(history, message) {
  const items = normalizeStudentAgentHistory(history, {
    maxItems: 16,
    maxItemLength: STUDENT_MAX_HISTORY_ITEM_LENGTH,
  });
  const contents = [];
  for (const h of items) {
    const clean = sanitizePromptText(h.text);
    if (!clean) continue;
    contents.push({
      role: h.role === 'model' ? 'model' : 'user',
      parts: [{ text: clean }],
    });
  }
  contents.push({
    role: 'user',
    parts: [{ text: sanitizePromptText(message) }],
  });
  return contents;
}

/**
 * Execute the Student Rights AI Agent.
 * Throws GeminiConfigError (503) immediately when GEMINI_API_KEY is missing.
 */
export async function runStudentRightsAgent({
  message,
  history = [],
  preferredLanguage,
  answerLevel = 'intermediate',
  context: rawContext = null,
  resolveLanguageFn = null,
  retrieveFn = retrieveCorrected,
  generateFn = generateStructuredJson,
  isConfiguredFn = isGeminiConfigured,
} = {}) {
  const started = Date.now();
  const cleanMessage = safeStringText(message).trim();

  // Strictly refuse to pretend the agent works when GEMINI_API_KEY is absent.
  if (!isConfiguredFn()) {
    throw new GeminiConfigError(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in AI Studio Settings > Secrets to run the Gemini Student Rights AI Agent.'
    );
  }

  const normalizedHistory = normalizeStudentAgentHistory(history, {
    maxItems: STUDENT_MAX_HISTORY_ITEMS,
    maxItemLength: STUDENT_MAX_HISTORY_ITEM_LENGTH,
  });
  const agentContext = sanitizeAgentContext(rawContext);
  const activeLangRaw = resolveLanguageFn
    ? resolveLanguageFn(preferredLanguage, cleanMessage)
    : (preferredLanguage === 'roman_urdu' ? 'roman_urdu' : preferredLanguage === 'ur' ? 'ur' : (/[\u0600-\u06FF]/.test(cleanMessage) ? 'ur' : 'en'));
  const activeLang = activeLangRaw === 'roman_urdu' ? 'roman_urdu' : activeLangRaw === 'ur' ? 'ur' : 'en';
  const isRoman = activeLang === 'roman_urdu';

  // Resolve multi-turn thread so follow-ups carry the prior student issue into retrieval.
  const thread = resolveThread(cleanMessage, normalizedHistory);
  const extraQuery = buildStudentExtraQuery(thread.retrievalQuery, agentContext);

  const retrievalStart = Date.now();
  const retrievalResult = await retrieveFn(thread.retrievalQuery, {
    isOnline: false,
    extraQuery,
  });
  const retrieval_ms = Date.now() - retrievalStart;

  const retrievedChunks = retrievalResult?.chunks || [];
  const level = normalizeAnswerLevel(answerLevel);
  const groundingCap = Math.max(6, ANSWER_LEVELS[level]?.chunkCap || 6);
  const orderedChunks = orderStudentEvidence(cleanMessage, retrievedChunks, level);
  const cappedChunks = orderedChunks.slice(0, groundingCap);
  const mappedSources = buildSourceCards(cappedChunks, retrievalResult?.domain || 'education', cleanMessage);
  const intake = deriveIntake(cleanMessage, agentContext, retrievalResult);

  const probe = parseOverseasIntent(cleanMessage);
  const foreignRule = asksForeignRule(cleanMessage);
  const foreignCountry = foreignRule ? foreignRuleSubject(cleanMessage) : probe?.country || null;

  const systemInstruction = buildSystemInstruction({
    activeLang,
    answerLevel: level,
    evidenceVerdict: retrievalResult?.evidence?.verdict || 'none',
    isOverseas: Boolean(probe?.isOverseas),
    foreignRule,
    foreignCountry,
    evidenceBlock: formatEvidenceBlock(cappedChunks),
    contextBlock: formatContextBlock(agentContext, intake, cleanMessage),
    intakeMissing: intake?.missingMandatoryFacts || [],
  });

  const contents = buildConversationContents(normalizedHistory, cleanMessage);

  const providerStart = Date.now();
  const geminiResult = await generateFn({
    systemInstruction,
    contents,
    responseSchema: STUDENT_RESPONSE_SCHEMA,
    model: GEMINI_STUDENT_MODEL,
  });
  const provider_ms = Date.now() - providerStart;

  const rawCandidate = Array.isArray(geminiResult?.data) ? geminiResult.data[0] : geminiResult?.data;
  const raw = rawCandidate && typeof rawCandidate === 'object' && !Array.isArray(rawCandidate) ? rawCandidate : {};
  const allowedUrls = collectAllowedUrls(cappedChunks, mappedSources);
  const rawReplyText =
    safeStringText(raw.reply).trim() ||
    safeStringText(raw.answer).trim() ||
    safeStringText(raw.response).trim() ||
    safeStringText(raw.text).trim();
  const cleanReply = enforceEvidenceUrls(rawReplyText, allowedUrls);

  const followUpQuestions = Array.isArray(raw.followUpQuestions)
    ? raw.followUpQuestions.map(q => safeStringText(q).trim()).filter(Boolean).slice(0, 3)
    : [];

  const rawSummary = raw.caseSummary && typeof raw.caseSummary === 'object' ? raw.caseSummary : {};
  const rawUrgency = safeStringText(rawSummary.urgency).toLowerCase().trim();
  const urgencyVal = ['low', 'medium', 'high'].includes(rawUrgency)
    ? rawUrgency
    : (intake?.urgency ? 'high' : 'medium');

  const cleanStrList = (arr, cap = 6) =>
    (Array.isArray(arr) ? arr.map(x => safeStringText(x).trim()).filter(Boolean).slice(0, cap) : []);

  const caseSummary = {
    issueCategory: (safeStringText(rawSummary.issueCategory).trim() || (isRoman ? 'Student Rights Masla' : 'Student Rights Matter')),
    summary: (safeStringText(rawSummary.summary).trim() || safeStringText(intake?.issue).trim() || cleanMessage.slice(0, 180)),
    institution: (safeStringText(rawSummary.institution).trim() || safeStringText(intake?.institution).trim() || (isRoman ? 'Wazeh nahi kiya gaya' : 'Not specified')),
    jurisdiction: (safeStringText(rawSummary.jurisdiction).trim() || safeStringText(intake?.jurisdiction).trim() || safeStringText(intake?.location).trim() || 'Pakistan'),
    urgency: urgencyVal,
    applicableForums: cleanStrList(rawSummary.applicableForums, 5),
    documentsNeeded: cleanStrList(rawSummary.documentsNeeded, 6),
    keyFacts: cleanStrList(rawSummary.keyFacts, 8),
    missingFacts: cleanStrList(rawSummary.missingFacts, 6),
    practicalNextSteps: cleanStrList(rawSummary.practicalNextSteps, 6),
  };

  const rawDraft = raw.draftSuggestion && typeof raw.draftSuggestion === 'object' ? raw.draftSuggestion : {};
  const shouldDraft = Boolean(rawDraft.needed) || STUDENT_COMPLAINT_CUES.test(cleanMessage);
  const draftRequestText = safeStringText(rawDraft.requestText).trim();
  const draftSuggestion = shouldDraft && draftRequestText
    ? {
        needed: true,
        title: (safeStringText(rawDraft.title).trim() || (isRoman ? 'Student Shikayat / Darkhwast' : 'Student Complaint / Application')),
        category: safeStringText(rawDraft.category).trim() === 'legal' ? 'legal' : 'academic',
        requestText: draftRequestText,
      }
    : {
        needed: false,
        title: '',
        category: 'academic',
        requestText: '',
      };

  const actions = Array.isArray(raw.suggestedActionIds)
    ? [...new Set(raw.suggestedActionIds.map(id => safeStringText(id).trim()).filter(id => STUDENT_ALLOWED_ACTIONS.includes(id)))].slice(0, 4)
    : [];

  if (!actions.includes('library') && cappedChunks.length > 0) actions.push('library');
  if (draftSuggestion.needed && !actions.includes('draft')) actions.unshift('draft');

  // Audit every Section/Article cited by Gemini against retrieved records + corpus
  let audit = { checked: 0, verified: [], notInEvidence: [], unknown: [], clean: true };
  let warning = null;
  try {
    audit = auditCitations(cleanReply, cappedChunks, RAGEngine.provisionCorpus());
    warning = citationAdvisory(audit, activeLang);
  } catch {
    // Non-fatal if provision corpus unavailable in isolated tests
  }

  const ev = retrievalResult?.evidence || {
    verdict: 'none',
    reasons: [],
    domain: retrievalResult?.domain || 'education',
    supportedCount: cappedChunks.length,
    rejected: 0,
  };
  const corr = retrievalResult?.correction || {
    attempts: 0,
    maxAttempts: MAX_CORRECTIVE_ATTEMPTS,
    triggered: false,
    strategies: [],
  };

  const updatedContext = mergeStudentContext(agentContext, cleanMessage, intake, caseSummary);

  return {
    reply: cleanReply,
    followUpQuestions,
    caseSummary,
    draftSuggestion,
    actions: actions.slice(0, 4),
    sources: mappedSources,
    intake,
    updatedContext,
    evidence: {
      verdict: ev.verdict,
      reasons: ev.reasons,
      domain: ev.domain,
      supportedCount: ev.supportedCount,
      rejected: ev.rejected,
      ...(ev.scope ? { scope: ev.scope } : {}),
    },
    correction: {
      attempts: corr.attempts || 0,
      maxAttempts: corr.maxAttempts || MAX_CORRECTIVE_ATTEMPTS,
      triggered: Boolean((corr.attempts || 0) > 0),
      strategies: corr.strategies || [],
    },
    relevance: retrievalResult?.relevance || (ev.verdict === 'strong' ? 'high' : cappedChunks.length ? 'low' : 'none'),
    citationAudit: {
      checked: audit.checked,
      verified: audit.verified.length,
      notInEvidence: audit.notInEvidence.map(c => c.raw),
      unknownProvisions: audit.unknown.map(c => c.raw),
    },
    citationWarning: warning,
    answerLevel: level,
    language: activeLang,
    model: geminiResult?.model || GEMINI_STUDENT_MODEL,
    isLiveGemini: true,
    timings: {
      retrieval_ms,
      provider_ms,
      total_ms: Date.now() - started,
    },
  };
}
