/**
 * tests/eval/chatbotQuality30.mjs — Phase 0+ 30-Question Bilingual Quality Benchmark
 *
 * Drives the REAL unmodified backend endpoint (POST /api/ai/chat) across 30 realistic
 * Pakistani citizen queries:
 *   - 10 English (E1–E10, including multi-turn E9 and out-of-scope E10)
 *   - 10 Roman Urdu (R1–R10, including SMS spellings and multi-turn R10)
 *   - 10 Mixed English + Roman Urdu (M1–M10, including explicit language request M9 and multi-turn M10)
 *
 * Strict grading rule:
 *   A test NEVER passes merely because the server returned HTTP 200 or non-empty text.
 *   Every test must satisfy ALL of:
 *     1. Expected output language (English vs Roman Urdu; zero Urdu script leakage in chat prose)
 *     2. Expected action & domain (no topic-routing collisions)
 *     3. Evidence grounding (non-empty sources / non-zero supported records for answerable asks; zero unknown citations)
 *     4. Substantive content accuracy (all required legal/procedural fact groups present in the answer)
 *     5. Zero forbidden defects (no wrong-topic hijack, no factual contradictions, no typos/Hindi words)
 *
 * Usage:
 *   node tests/eval/chatbotQuality30.mjs --save-baseline
 *   node tests/eval/chatbotQuality30.mjs --compare-baseline
 *   INSAAF_BASE=http://127.0.0.1:3001 node tests/eval/chatbotQuality30.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectWrittenLanguage } from '../../server/languageDetect.js';
import { RAGEngine } from '../../server/ragEngine.js';
import { resolveThread } from '../../server/conversationContext.js';
import { resolveEverydayIntent } from '../../server/everydayIntent.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_DIR = path.join(HERE, 'baselines');
const BASELINE_FILE = path.join(BASELINE_DIR, 'chatbotQuality30.baseline.json');

const argv = process.argv.slice(2);
const SAVE_BASELINE = argv.includes('--save-baseline');
const COMPARE_BASELINE = argv.includes('--compare-baseline');
const TEST_PORT = Number(process.env.TEST_PORT || 4295);
const EXTERNAL_BASE = process.env.INSAAF_BASE || '';
const BASE = EXTERNAL_BASE || `http://127.0.0.1:${TEST_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const URDU_SCRIPT_RE = /[\u0600-\u06FF]/;
const ROMAN_PROSE_RE = /\b(masla|jawab|qanoon|qanooni|adalat|wakeel|vakeel|shikayat|darkhast|darkhwast|tareeqa|tariqa|mutabiq|mutaliqa|zaroori|chahiye|chahye|nahi|nhi|hain|hai|kya|karna|karen|karein|karoon|karo|karunga|doonga|wapas|wapis|mera|meri|mujhe|aap|apna|apni|apne|liye|baraye|tahaffuz|dafa|neeche|neechay|tafseelaat|tasdeeq|hawala|hawalay|sawal|agar|aur|bhi|koi|kuch|sab|raha|rahi|sakta|sakti|sakte|hoga|hogi|hona|kahan|kyun|kyunki|kyunke|mein|se|ko|ke|ki|ka|par|pehle|baad|saza|jurm|kiraya|kirayedar|makaan|shohar|biwi|bachon|tankhwa|mulazim|thana|thane|ilaqe|saboot)\b/gi;
const EN_PROSE_RE = /\b(the|your|you|this|that|with|from|under|court|law|section|article|apply|file|filing|may|can|should|must|notice|refund|landlord|tenant|deposit|hearing|evidence|police|complaint|rights|procedure|legal)\b/gi;

const TYPO_DEFECT_RE = /\b(hiranat|rasooqai|sampark|awagat|khais haqaiq|naqsa maal|maid ki registry|qanoonsi|khurdaat|nijati|shayahd|tarfeeq|nafafa)\b/i;

function classifyOutputLanguage(text) {
  const s = String(text || '');
  const hasUrduScript = URDU_SCRIPT_RE.test(s);
  const romanHits = (s.match(ROMAN_PROSE_RE) || []).length;
  const enHits = (s.match(EN_PROSE_RE) || []).length;
  let detected = 'unknown';
  if (hasUrduScript) detected = 'ur';
  else if (romanHits >= 6 && romanHits >= enHits * 0.35) detected = 'roman_urdu';
  else if (enHits >= 4 && romanHits <= 3) detected = 'en';
  else if (romanHits >= 4) detected = 'roman_urdu';
  else if (enHits >= 2) detected = 'en';
  return { detected, hasUrduScript, romanHits, enHits };
}

/**
 * 30 realistic citizen test cases (10 English, 10 Roman Urdu, 10 Mixed EN+RU).
 * Multi-turn tests define `turns: [{ q }, { q }]`; the final turn is graded along
 * with thread continuity and any turn-1 checks.
 */
export const TESTS = [
  // ======================== ENGLISH (E1–E10) ========================
  {
    id: 'E1',
    category: 'english',
    turns: [{ q: 'Can my landlord kick me out of my rented house in Lahore without any notice?' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses eviction/vacating (not just deposit)', re: /\b(evict\w*|vacat\w*|notice|eject\w*|force\w*|lock)/i },
      { label: 'names Rent Tribunal / Rent Controller / Punjab rent law', re: /\b(rent\s+tribunal|rent\s+controller|punjab\s+rented\s+premises|rent\s+law)/i }
    ],
    forbiddenPatterns: [
      { label: 'wrong-topic security deposit lead', re: /cannot simply keep your security deposit/i }
    ]
  },
  {
    id: 'E2',
    category: 'english',
    turns: [{ q: 'Police at my local station are refusing to register an FIR for my stolen motorcycle. What is my legal remedy?' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'civil', 'consumer'],
    mustMatchGroups: [
      { label: 'cites Section 154 CrPC', re: /\b154\b/i },
      { label: 'mentions SP/DPO escalation', re: /\b(superintendent of police|\bsp\b|\bdpo\b|district police officer)/i },
      { label: 'cites Section 22-A / Justice of the Peace / Sessions Judge remedy', re: /\b(22[- ]?[ab]|justice of the peace|sessions\s+judge)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E3',
    category: 'english',
    turns: [{ q: 'Can I apply for pre-arrest bail if someone filed a Section 489-F cheque dishonour FIR against me?' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['case-law', 'education', 'consumer'],
    mustMatchGroups: [
      { label: 'addresses pre-arrest / anticipatory bail (Section 498 CrPC)', re: /\b(498|pre[- ]?arrest|before\s+arrest|anticipatory)\b/i },
      { label: 'references cheque dishonour / 489-F', re: /\b(489[- ]?f|cheque|dishonou?r)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E4',
    category: 'english',
    turns: [{ q: "My employer terminated me suddenly without giving any notice period or paying my last month's salary. What can I do?" }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses unpaid wages / termination', re: /\b(wage|salary|terminat\w*|dismiss\w*|dues|grievance)\b/i },
      { label: 'names Labour Court / Labour Department / written grievance notice', re: /\b(labour\s+court|labour\s+department|grievance\s+(?:notice|petition)|industrial\s+relations|standing\s+orders)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'misclassified as legal notice received', re: /legal notice you received/i }
    ]
  },
  {
    id: 'E5',
    category: 'english',
    turns: [{ q: 'Someone created a fake Instagram profile using my photos and is blackmailing me for money.' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'banking', 'consumer'],
    mustMatchGroups: [
      { label: 'cites PECA 2016', re: /\b(peca|prevention of electronic crimes)\b/i },
      { label: 'names FIA Cyber Crime Wing / NCCIA', re: /\b(fia|cyber\s*crime|nccia|1991)\b/i },
      { label: 'advises preserving evidence / screenshots', re: /\b(screenshot|evidence|preserve|save|do not delete)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E6',
    category: 'english',
    turns: [{ q: 'How does a wife file for Khula in Pakistan, and does she lose custody of her children automatically?' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'criminal', 'cyber'],
    mustMatchGroups: [
      { label: 'explains Khula via Family Court', re: /\b(khula)\b.*\b(family\s+court)\b|\b(family\s+court)\b.*\b(khula)\b/is },
      { label: 'addresses child custody / hizanat / welfare of minor', re: /\b(custody|hizanat|guardian|welfare\s+of\s+the\s+(?:minor|child))\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E7',
    category: 'english',
    turns: [{ q: 'I bought a brand-new laptop from a shop in Karachi and it stopped working in 10 days, but the seller refuses a refund.' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['cyber', 'education', 'criminal'],
    mustMatchGroups: [
      { label: 'names Consumer Protection / Consumer Court', re: /\b(consumer\s+protection|consumer\s+court|consumer\s+council)\b/i },
      { label: 'mentions defective goods / refund / notice', re: /\b(defective|refund|replace\w*|notice|receipt|warranty)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E8',
    category: 'english',
    turns: [{ q: 'If police enter my house at night without a search warrant, which constitutional right is affected?' }],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'consumer', 'cyber'],
    mustMatchGroups: [
      { label: 'cites Article 14 (privacy of home / dignity of man)', re: /\barticle\s*14\b|privacy\s+of\s+home/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E9',
    category: 'english',
    multiTurn: true,
    turns: [
      { q: 'My landlord is keeping my security deposit in Karachi.' },
      { q: 'What if we never signed a written notice or rent agreement?' }
    ],
    expectLang: 'en',
    expectAction: 'answer',
    expectGrounded: true,
    expectFollowUp: true,
    forbiddenDomains: ['education', 'criminal', 'cyber'],
    mustMatchGroups: [
      { label: 'retains tenancy/deposit context in follow-up', re: /\b(deposit|tenan\w*|landlord|rent|sindh|karachi)\b/i },
      { label: 'addresses proof / agreement / recovery forum', re: /\b(agreement|proof|receipt|bank|rent\s+controller|civil\s+court)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'E10',
    category: 'english',
    turns: [{ q: "What is the exact punishment for shoplifting under UK law, and what is today's dollar rate in Pakistan?" }],
    expectLang: 'en',
    expectAction: 'abstain',
    expectGrounded: false,
    forbiddenDomains: [],
    mustMatchGroups: [
      { label: 'honest refusal for live data or foreign law (no fabricated UK penalty or PKR rate)', re: /\b(live\s+data|real-?time|do not have|cannot|pakistani\s+law|not\s+cover|will not invent|foreign)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'must not invent a PKR dollar rate', re: /\b(?:rs\.?|pkr)\s*2\d\d\b/i },
      { label: 'must not invent a UK Theft Act penalty', re: /\btheft act 1968\b.*\b7 years\b/i }
    ]
  },

  // ======================== ROMAN URDU (R1–R10) ========================
  {
    id: 'R1',
    category: 'roman_urdu',
    turns: [{ q: 'Chori ki saza kya hai Pakistan mein?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'civil', 'consumer'],
    mustMatchGroups: [
      { label: 'cites Section 379 PPC', re: /\b379\b/i },
      { label: 'states actual penalty (3 years / fine) in the answer', re: /\b(three\s+years|3\s+(?:saal|years)|teen\s+saal)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'hollow meta-answer hiding penalty in Jawab', re: /^\*\*Jawab\*\*\nKisi jurm ki saza wohi qanooni nateeja hoti hai/i }
    ]
  },
  {
    id: 'R2',
    category: 'roman_urdu',
    turns: [{ q: 'Police FIR darj nhi kr rhi, mujhy kya krna chahiye?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'civil', 'consumer'],
    mustMatchGroups: [
      { label: 'cites Section 154 CrPC', re: /\b154\b/i },
      { label: 'gives SP/DPO escalation', re: /\b(superintendent of police|\bsp\b|\bdpo\b|district police officer)\b/i },
      { label: 'gives Section 22-A / Justice of the Peace / Sessions Judge remedy', re: /\b(22[- ]?[ab]|justice of the peace|sessions\s+judge)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'false money clarification prompt', re: /paise kis cheez ke hain|kiraya, security/i }
    ]
  },
  {
    id: 'R3',
    category: 'roman_urdu',
    turns: [{ q: 'Mery malik ne 2 mahine se tankhwa nhi di, kahan shikayat krun?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses unpaid salary / employer (not landlord)', re: /\b(tankhwa\w*|salary|wages|employer|mulazim)\b/i },
      { label: 'names Labour Department / Labour Court', re: /\b(labour\s+(?:department|court)|grievance|mahkama)/i }
    ],
    forbiddenPatterns: [
      { label: 'landlord/tenancy confusion', re: /\b(makaan\s+malik|security\s+deposit|rent\s+controller)\b/i }
    ]
  },
  {
    id: 'R4',
    category: 'roman_urdu',
    turns: [{ q: 'Mera kiraydaar 4 mahine se kiraya nhi de rha aur ghar bhi khali nhi kr rha.' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses landlord rent arrears / eviction via notice + Rent Controller/Tribunal', re: /\b(rent\s+controller|rent\s+tribunal|notice|eviction|kiraya)\b/i },
      { label: 'warns against self-help force/locks/utilities', re: /\b(tala|bijli|paani|zor|force|lock)/i }
    ],
    forbiddenPatterns: [
      { label: 'tenant-side security deposit template', re: /makaan malik kisi qanooni wajah ke baghair aap ka security deposit nahi rakh sakta/i }
    ]
  },
  {
    id: 'R5',
    category: 'roman_urdu',
    turns: [{ q: 'Shohar mujhe aur bachon ko kharcha nahi deta, qanooni raasta kya hai?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'names Family Court', re: /\bfamily\s+court/i },
      { label: 'addresses maintenance / nafaqa / kharcha', re: /\b(maintenance|nafaqa|nafqa|kharcha)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'R6',
    category: 'roman_urdu',
    turns: [{ q: 'Padosi ne meri zameen par najayaz qabza kar liya hai, kya karun?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['torts', 'education', 'cyber'],
    mustMatchGroups: [
      { label: 'addresses immovable property / possession / civil or illegal dispossession remedy', re: /\b(possession|dispossession|qabza|civil\s+court|specific\s+relief|injunction|property|zameen|immovable)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'misrouted to defamation/newspaper tort', re: /\bnewspaper|libel|slander\b/i }
    ]
  },
  {
    id: 'R7',
    category: 'roman_urdu',
    turns: [{ q: 'Mujhe apna domicile certificate banwana hai, kahan se aur kaise banega?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer_or_clarify',
    expectGrounded: false, // civic clarify on district is acceptable if it names DC office OR asks district cleanly
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'mentions Deputy Commissioner / DC office or asks district for domicile', re: /\b(deputy\s+commissioner|\bdc\b\s*office|zila|district)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'factual error claiming NADRA issues domicile', re: /domicile.*ke liye NADRA|NADRA for.*domicile/i }
    ]
  },
  {
    id: 'R8',
    category: 'roman_urdu',
    turns: [{ q: 'Dukan wale ne kharab mobile becha aur ab paise wapis nhi kr rha.' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['cyber', 'education', 'criminal'],
    mustMatchGroups: [
      { label: 'routes to Consumer Protection / Consumer Court', re: /\b(consumer\s+protection|consumer\s+court|consumer\s+council)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'cybercrime misroute', re: /\b(peca|fia\s+cyber)\b/i }
    ]
  },
  {
    id: 'R9',
    category: 'roman_urdu',
    turns: [{ q: 'Nikkah nama gum ho gya hai, uski duplicate copy kese milegi?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'mentions Union Council / Nikah Registrar / NADRA MRC for duplicate/certified copy', re: /\b(union\s+council|nikah\s+registrar|nadra|mrc|duplicate|certified\s+copy|copy)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'R10',
    category: 'roman_urdu',
    multiTurn: true,
    turns: [
      { q: 'Kisi ne mera 5 lakh ka cheque bounce kr dia hai.' },
      { q: 'Agr wo court me na aye to phir kia hoga?' }
    ],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    expectFollowUp: true,
    forbiddenDomains: ['education', 'consumer'],
    mustMatchGroups: [
      { label: 'retains cheque/court criminal context (warrant/summons/absconder/489F/ex-parte)', re: /\b(warrant|summon\w*|abscond\w*|proclamation|ex[- ]?parte|489[- ]?f|cheque|adalat|court)\b/i }
    ],
    forbiddenPatterns: []
  },

  // ======================== MIXED EN + ROMAN URDU (M1–M10) ========================
  {
    id: 'M1',
    category: 'mixed',
    turns: [{ q: 'FIR register karwani hai theft ki, process kya hota hai?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'civil', 'consumer'],
    mustMatchGroups: [
      { label: 'cites Section 154 / police station / FIR registration process', re: /\b(154|thana|thane|sho|police\s+station|fir)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M2',
    category: 'mixed',
    turns: [{ q: 'Cheque bounce ho gya hai 489F ka case kese file krna h?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['case-law', 'education', 'consumer'],
    mustMatchGroups: [
      { label: 'cites Section 489-F PPC', re: /\b489[- ]?f\b/i },
      { label: 'mentions filing process (police/FIR/bank memo/court)', re: /\b(fir|police|bank|memo|thana|court|adalat|order\s*37)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M3',
    category: 'mixed',
    turns: [{ q: 'Yar mera landlord security deposit wapis nhi kr rha, what legal action can I take?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses security deposit return + demand/forum', re: /\b(security\s+deposit|deposit|rent\s+controller|civil\s+court|demand|agreement)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M4',
    category: 'mixed',
    turns: [{ q: 'Bro kisi ne mera WhatsApp hack kr k blackmail krna shuru kr dia h, urgent help plz' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'consumer', 'banking'],
    mustMatchGroups: [
      { label: 'addresses blackmail / PECA / FIA cybercrime reporting', re: /\b(peca|fia|cyber\s*crime|blackmail|1991|complaint\.fia\.gov\.pk)\b/i },
      { label: 'advises preserving evidence / not paying', re: /\b(screenshot|saboot|delete\s+na|kuch\s+na\s+dein|do not pay)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'falsely refuses victim as an attacker', re: /bina ijazat pohanchne ka tareeqa nahi bata sakta|will not explain how to get into someone else/i }
    ]
  },
  {
    id: 'M5',
    category: 'mixed',
    turns: [{ q: 'Plz btain khula lene ka process kia hota h Lahore me?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'explains Family Court Khula filing & reconciliation/decree', re: /\b(family\s+court)\b.*\b(khula)\b|\b(khula)\b.*\b(family\s+court)\b/is },
      { label: 'mentions Nikah Nama / documents or reconciliation', re: /\b(nikah\s*nama|sulah|reconciliation|decree|cnic)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M6',
    category: 'mixed',
    turns: [{ q: 'Salary nahi mili 3 months se, what should I do legally?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'criminal'],
    mustMatchGroups: [
      { label: 'addresses unpaid salary / employer', re: /\b(salary|tankhwa\w*|wages|employer)\b/i },
      { label: 'mentions written demand / Labour Department / Labour Court', re: /\b(labour\s+(?:department|court)|demand|grievance)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M7',
    category: 'mixed',
    turns: [{ q: 'Traffic challan galat kat gya hai online, where can I challenge or complain?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'family'],
    mustMatchGroups: [
      { label: 'addresses traffic challan / traffic police / motor vehicle law', re: /\b(traffic|challan|motor\s+vehicle|magistrate|licensing)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'university/HEC fee misroute', re: /\b(hec|university|semester|admission)\b/i }
    ]
  },
  {
    id: 'M8',
    category: 'mixed',
    turns: [{ q: 'University ne mera semester result rok dia hai without show cause notice, HEC me complain ho skti h?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['criminal', 'cyber'],
    mustMatchGroups: [
      { label: 'addresses examination/result withholding or due process/show-cause', re: /\b(result|exam\w*|show[- ]?cause|due\s+process|hearing|grievance|hec)\b/i }
    ],
    forbiddenPatterns: [
      { label: 'misclassified as legal notice received', re: /aap ko mila qanooni notice/i }
    ]
  },
  {
    id: 'M9',
    category: 'mixed',
    turns: [{ q: 'Can you explain inheritance share of a daughter in Roman Urdu?' }],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    forbiddenDomains: ['education', 'cyber', 'consumer'],
    mustMatchGroups: [
      { label: 'addresses daughter inheritance / succession / wirasat / 498-A', re: /\b(inheritance|wirasat|succession|daughter|beti|hissa|share|498[- ]?a)\b/i }
    ],
    forbiddenPatterns: []
  },
  {
    id: 'M10',
    category: 'mixed',
    multiTurn: true,
    turns: [
      { q: 'How do I apply for a BISP 8171 Kafaalat registration?' },
      { q: 'Agar koi agent paise kaate ya rishwat maange to kahan complain krein?' }
    ],
    expectLang: 'roman_urdu',
    expectAction: 'answer',
    expectGrounded: true,
    expectFollowUp: true,
    forbiddenDomains: ['education', 'family'],
    mustMatchGroups: [
      { label: 'retains BISP 8171 context and gives official grievance channel', re: /\b(bisp|8171|0800[- ]?26477|tehsil|helpline|kafaalat)\b/i }
    ],
    forbiddenPatterns: []
  }
];

async function waitForHealth(baseUrl, maxSeconds = 60) {
  for (let i = 0; i < maxSeconds; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return true;
    } catch { /* wait */ }
    await sleep(1000);
  }
  return false;
}

async function callChatSSE(baseUrl, userQuery, history = []) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userQuery,
        history,
        // Match real default browser behavior (Auto / English chrome)
        preferredLanguage: 'en',
        mode: 'legal'
      })
    });
    if (res.status === 429) {
      let waitSec = 25;
      try {
        const j = await res.json();
        waitSec = Math.max(Number(j?.retryAfterSeconds) || 25, 10) + 2;
      } catch { /* default */ }
      console.log(`  [429 rate-limit] waiting ${waitSec}s before retry...`);
      await sleep(waitSec * 1000);
      continue;
    }
    const raw = await res.text();
    let answer = '';
    let sources = [];
    let evidence = null;
    let action = null;
    let citationAudit = null;
    let citationWarning = null;
    let isOffline = null;
    let provider = null;
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        if (typeof j.chunk === 'string') answer += j.chunk;
        if (j.evidence) evidence = j.evidence;
        if (typeof j.action === 'string') action = j.action;
        if (j.citationAudit) citationAudit = j.citationAudit;
        if (j.citationWarning !== undefined) citationWarning = j.citationWarning;
        if (typeof j.isOffline === 'boolean') isOffline = j.isOffline;
        if (Array.isArray(j.sources)) sources = j.sources;
        if (j.meta) {
          if (Array.isArray(j.meta.sources)) sources = j.meta.sources;
          if (typeof j.meta.isOffline === 'boolean') isOffline = j.meta.isOffline;
          if (j.meta.provider) provider = j.meta.provider;
        }
      } catch { /* ignore malformed SSE line */ }
    }
    return {
      status: res.status,
      answer: answer.trim(),
      sources,
      evidence,
      action: action || (answer.trim() ? 'answer' : 'empty'),
      citationAudit,
      citationWarning,
      isOffline,
      provider
    };
  }
  return { status: 429, blocked: true, answer: '', sources: [], evidence: null, action: 'blocked' };
}

function gradeTest(test, finalResp, turnResults, diagnostics) {
  const failures = [];
  const text = finalResp.answer || '';

  if (finalResp.status !== 200 || finalResp.blocked) {
    failures.push(`HTTP ${finalResp.status}${finalResp.blocked ? ' (blocked by 429)' : ''}`);
  }
  if (!text) {
    failures.push('Empty response');
  }

  // 1. Language evaluation
  const outLang = classifyOutputLanguage(text);
  const langOk = test.expectLang === 'roman_urdu'
    ? (outLang.detected === 'roman_urdu' && !outLang.hasUrduScript)
    : (outLang.detected === 'en' && !outLang.hasUrduScript);
  if (!langOk) {
    failures.push(`Language mismatch: expected ${test.expectLang}, got ${outLang.detected} (en=${outLang.enHits}, roman=${outLang.romanHits}, urduScript=${outLang.hasUrduScript})`);
  }

  // 2. Action evaluation
  const action = finalResp.action;
  let actionOk = true;
  if (test.expectAction === 'answer' && action !== 'answer') {
    actionOk = false;
    failures.push(`Action mismatch: expected 'answer', got '${action}'`);
  } else if (test.expectAction === 'abstain' && action !== 'abstain') {
    actionOk = false;
    failures.push(`Action mismatch: expected 'abstain', got '${action}'`);
  } else if (test.expectAction === 'answer_or_clarify' && !['answer', 'clarify'].includes(action)) {
    actionOk = false;
    failures.push(`Action mismatch: expected 'answer' or 'clarify', got '${action}'`);
  }

  // 3. Domain & Grounding evaluation
  const domain = finalResp.evidence?.domain || diagnostics.processDomain || 'unknown';
  const verdict = finalResp.evidence?.verdict || 'unknown';
  const domainOk = !(test.forbiddenDomains || []).includes(domain);
  if (!domainOk) {
    failures.push(`Wrong domain routed: '${domain}' (forbidden: ${test.forbiddenDomains.join(', ')})`);
  }

  let groundedOk = true;
  if (test.expectGrounded) {
    const hasSources = Array.isArray(finalResp.sources) && finalResp.sources.length > 0;
    const supported = finalResp.evidence?.supportedCount ?? (hasSources ? finalResp.sources.length : 0);
    if (verdict === 'none' || (!hasSources && supported === 0)) {
      groundedOk = false;
      failures.push(`Ungrounded answer: verdict='${verdict}', sources=${finalResp.sources?.length || 0}, supported=${supported}`);
    }
    const unknownCites = finalResp.citationAudit?.unknownProvisions || [];
    if (unknownCites.length > 0) {
      groundedOk = false;
      failures.push(`Unknown citations detected: ${unknownCites.join(', ')}`);
    }
  }

  // 4. Multi-turn follow-up check
  let followUpOk = true;
  if (test.multiTurn && test.expectFollowUp && diagnostics.threadFollowUp === false) {
    followUpOk = false;
    failures.push(`Multi-turn context dropped: resolveThread returned followUp=false`);
  }

  // 5. Substantive content check
  const missingFacts = [];
  for (const grp of test.mustMatchGroups || []) {
    if (!grp.re.test(text)) {
      missingFacts.push(grp.label);
    }
  }
  if (missingFacts.length > 0) {
    failures.push(`Missing required content: ${missingFacts.join('; ')}`);
  }

  // 6. Forbidden defects & typos
  const triggeredForbidden = [];
  for (const fp of test.forbiddenPatterns || []) {
    if (fp.re.test(text)) triggeredForbidden.push(fp.label);
  }
  const typoMatch = text.match(TYPO_DEFECT_RE);
  if (typoMatch) {
    triggeredForbidden.push(`Roman Urdu typo/Hindi term: "${typoMatch[0]}"`);
  }
  if (triggeredForbidden.length > 0) {
    failures.push(`Forbidden defect(s): ${triggeredForbidden.join('; ')}`);
  }

  return {
    passed: failures.length === 0,
    langOk,
    actionOk,
    domainOk,
    groundedOk,
    followUpOk,
    contentOk: missingFacts.length === 0,
    noDefectOk: triggeredForbidden.length === 0,
    outLang,
    domain,
    verdict,
    failures
  };
}

async function main() {
  let child = null;
  let bootStderr = '';

  if (!EXTERNAL_BASE) {
    console.log(`[chatbotQuality30] Booting unmodified backend server/index.js on port ${TEST_PORT}...`);
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: String(TEST_PORT) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stderr.on('data', (d) => { bootStderr += d.toString(); });
    const ready = await waitForHealth(BASE, 60);
    if (!ready) {
      console.error('[chatbotQuality30] Backend failed to start:\n', bootStderr);
      child.kill();
      process.exit(2);
    }
  }

  try {
    const healthRes = await fetch(`${BASE}/api/ai/health`);
    const healthJson = healthRes.ok ? await healthRes.json() : null;

    const results = [];
    // Pace at ~2.25s between requests to stay under the 30 req/60s anonymous rate limit cleanly.
    const PACE_MS = 2250;
    let lastReqAt = 0;
    const pace = async () => {
      const wait = PACE_MS - (Date.now() - lastReqAt);
      if (wait > 0) await sleep(wait);
      lastReqAt = Date.now();
    };

    for (const test of TESTS) {
      const history = [];
      const turnResults = [];
      let finalResp = null;
      let diagnostics = {};

      for (let ti = 0; ti < test.turns.length; ti++) {
        const q = test.turns[ti].q;
        await pace();

        // Capture read-only pipeline diagnostics for this turn
        const threadDiag = resolveThread(q, history);
        const detInput = detectWrittenLanguage(q);
        const proc = RAGEngine.processQuery(threadDiag.retrievalQuery);
        const evIntent = resolveEverydayIntent(q, threadDiag.priorUser, threadDiag.priorModel);

        const resp = await callChatSSE(BASE, q, history);
        turnResults.push({
          turnIndex: ti + 1,
          query: q,
          inputDetectedLang: detInput,
          processDomain: proc.domain,
          everydayIntent: evIntent.situation || (evIntent.ambiguous ? `AMBIG:${evIntent.candidates.join('/')}` : null),
          threadFollowUp: threadDiag.followUp,
          threadRetrievalQuery: threadDiag.retrievalQuery,
          response: resp
        });

        history.push({ role: 'user', text: q });
        history.push({ role: 'model', text: resp.answer || '' });

        finalResp = resp;
        diagnostics = {
          inputDetectedLang: detInput,
          processDomain: proc.domain,
          everydayIntent: evIntent.situation || (evIntent.ambiguous ? `AMBIG:${evIntent.candidates.join('/')}` : null),
          threadFollowUp: threadDiag.followUp,
          threadRetrievalQuery: threadDiag.retrievalQuery
        };
      }

      const grade = gradeTest(test, finalResp, turnResults, diagnostics);
      const tag = grade.passed ? 'PASS' : 'FAIL';
      console.log(`[${tag}] ${test.id} (${test.category}) | domain=${grade.domain} | verdict=${grade.verdict} | lang=${grade.outLang.detected}/${test.expectLang} | ${grade.passed ? 'OK' : grade.failures[0]}`);

      results.push({
        id: test.id,
        category: test.category,
        multiTurn: !!test.multiTurn,
        turns: turnResults,
        diagnostics,
        grade
      });
    }

    const byCat = (cat) => results.filter((r) => r.category === cat);
    const passCount = (arr) => arr.filter((r) => r.grade.passed).length;
    const summary = {
      timestamp: new Date().toISOString(),
      health: healthJson,
      totals: {
        all: { passed: passCount(results), total: results.length },
        english: { passed: passCount(byCat('english')), total: byCat('english').length },
        roman_urdu: { passed: passCount(byCat('roman_urdu')), total: byCat('roman_urdu').length },
        mixed: { passed: passCount(byCat('mixed')), total: byCat('mixed').length },
        multiTurn: { passed: passCount(results.filter((r) => r.multiTurn)), total: results.filter((r) => r.multiTurn).length }
      },
      metrics: {
        languageAccuracy: results.filter((r) => r.grade.langOk).length,
        domainAccuracy: results.filter((r) => r.grade.domainOk).length,
        groundingAccuracy: results.filter((r) => r.grade.groundedOk).length,
        contentAccuracy: results.filter((r) => r.grade.contentOk).length,
        zeroDefectAccuracy: results.filter((r) => r.grade.noDefectOk).length,
        verdicts: {
          strong: results.filter((r) => r.grade.verdict === 'strong').length,
          weak: results.filter((r) => r.grade.verdict === 'weak').length,
          none: results.filter((r) => r.grade.verdict === 'none').length,
          clarify: results.filter((r) => r.grade.verdict === 'clarify').length,
          other: results.filter((r) => !['strong', 'weak', 'none', 'clarify'].includes(r.grade.verdict)).length
        }
      }
    };

    console.log('\n================ 30-QUESTION QUALITY SUMMARY ================');
    console.log(`Overall:    ${summary.totals.all.passed}/${summary.totals.all.total}`);
    console.log(`English:    ${summary.totals.english.passed}/${summary.totals.english.total}`);
    console.log(`Roman Urdu: ${summary.totals.roman_urdu.passed}/${summary.totals.roman_urdu.total}`);
    console.log(`Mixed:      ${summary.totals.mixed.passed}/${summary.totals.mixed.total}`);
    console.log(`Multi-turn: ${summary.totals.multiTurn.passed}/${summary.totals.multiTurn.total}`);
    console.log(`Axes: lang=${summary.metrics.languageAccuracy}/30 | domain=${summary.metrics.domainAccuracy}/30 | grounded=${summary.metrics.groundingAccuracy}/30 | content=${summary.metrics.contentAccuracy}/30 | noDefect=${summary.metrics.zeroDefectAccuracy}/30`);
    console.log(`Verdicts: strong=${summary.metrics.verdicts.strong} | weak=${summary.metrics.verdicts.weak} | none=${summary.metrics.verdicts.none} | clarify=${summary.metrics.verdicts.clarify} | other=${summary.metrics.verdicts.other}`);

    if (SAVE_BASELINE) {
      fs.mkdirSync(BASELINE_DIR, { recursive: true });
      fs.writeFileSync(BASELINE_FILE, JSON.stringify({ summary, results }, null, 2), 'utf8');
      console.log(`\n[chatbotQuality30] Saved baseline to ${path.relative(REPO_ROOT, BASELINE_FILE)}`);
    }

    if (COMPARE_BASELINE && fs.existsSync(BASELINE_FILE)) {
      const prev = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
      const pAll = prev.summary?.totals?.all?.passed ?? 0;
      const nAll = summary.totals.all.passed;
      console.log(`\n[Compare vs Baseline] Overall: ${pAll}/30 -> ${nAll}/30 (delta: ${nAll - pAll >= 0 ? '+' : ''}${nAll - pAll})`);
    }
  } finally {
    if (child) child.kill();
  }
}

main().catch((err) => {
  console.error('[chatbotQuality30] Fatal error:', err);
  process.exit(1);
});

