/**
 * tests/unit/testEducationRouting.mjs — Education & HEC Legal Routing Regression Suite
 *
 * Verifies the fix for the offline client defect:
 *   "Agr teacher jan bujh kr gusse me fail kr rhe ho to kia krein"
 *   (previously leaked into Article 24 Right to Property or returned no education routing).
 *
 * Covers all 7 required scenarios + multi-turn thread isolation:
 *   1. Roman Urdu teacher deliberately failing (standalone, after property-rights turn,
 *      after fundamental-rights turn, and follow-up turn naming institution level)
 *   2. English unfair marking complaint (professor personal grudge — no consumer hijack)
 *   3. University result withheld without hearing/notice (+ M8 Roman Urdu preservation)
 *   4. Rechecking request (rechecking vs re-evaluation, no universal fixed deadline)
 *   5. Private university grievance (public vs private distinction, no ODL/fabricated HEC portal)
 *   6. School teacher misconduct (explicit school-level corpus gap, no rights/Articles 8&11/harassment hijack)
 *   7. University discrimination allegation (grievance escalation, no generic student overview)
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveThread } from '../../server/conversationContext.js';
import { resolveEverydayIntent, everydayClarification } from '../../server/everydayIntent.js';
import { RAGEngine } from '../../server/ragEngine.js';
import { retrieveCorrected } from '../../server/evidenceGate.js';
import { composeOwnedModelAnswer } from '../../server/ownedModel.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

function httpPostChat(port, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/ai/chat',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let text = '';
        let sources = [];
        let evidence = null;
        let action = null;
        for (const line of raw.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const p = line.slice(6).trim();
          if (!p || p === '[DONE]') continue;
          try {
            const j = JSON.parse(p);
            if (typeof j.chunk === 'string') text += j.chunk;
            if (Array.isArray(j.sources)) sources = j.sources;
            if (j.meta && Array.isArray(j.meta.sources)) sources = j.meta.sources;
            if (j.evidence) evidence = j.evidence;
            if (typeof j.action === 'string') action = j.action;
          } catch { /* ignore non-JSON SSE */ }
        }
        resolve({ status: res.statusCode, text: text.trim(), sources, evidence, action });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function waitForHealth(port, timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        if (Date.now() - start > timeoutMs) return reject(new Error('Server health timeout'));
        setTimeout(poll, 350);
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return reject(new Error('Server health timeout'));
        setTimeout(poll, 350);
      });
    };
    poll();
  });
}

const FORBIDDEN_ART24_RE = /\barticle\s*24\b|protection\s+of\s+property\s+rights|right\s+to\s+property|deprived\s+of\s+his\s+property/i;
const FORBIDDEN_CONSUMER_RE = /\bunfair\s+trade\s+practices?\b|\bconsumer\s+protection\b|false\s+representation\s+of\s+goods/i;
const FORBIDDEN_HARASSMENT_RE = /\bsexual\s+harassment\b|\binquiry\s+committee\s+harassment\b|\bhec_harassment_policy\b/i;
const FORBIDDEN_ODL_RE = /\bopen,\s*distance\s+and\s+online\s+learning\b|\bodl\s+policy\b/i;

function assertNoBadSources(sources, context) {
  for (const s of sources || []) {
    const id = `${s.docId || ''} ${s.key || ''} ${s.title || ''} ${s.chunkTitle || ''}`;
    assert.ok(!/constitution_1973.*24|fundamental_rights.*18|article\s*24/i.test(id),
      `${context}: Article 24 source leaked (${id})`);
    assert.ok(!/consumer_protection|UNFAIR_TRADE_PRACTICES/i.test(id),
      `${context}: Consumer protection source leaked (${id})`);
    assert.ok(!/hec_harassment_policy|edu_anti_harassment|HEC_HARASSMENT_POLICY/i.test(id),
      `${context}: Sexual harassment source leaked (${id})`);
    assert.ok(!/hec_odl_policy/i.test(id),
      `${context}: HEC ODL policy should not be universally applied (${id})`);
  }
}

console.log('\n--- Unit checks: thread isolation, everydayIntent, ragEngine, evidenceGate ---');

const BUG_Q = 'Agr teacher jan bujh kr gusse me fail kr rhe ho to kia krein';

await check('1a. Bug query is standalone after unrelated property-rights turn (no thread contamination)', () => {
  const th1 = resolveThread(BUG_Q, [
    { role: 'user', text: 'What are my property rights in Pakistan?' },
    { role: 'model', text: 'Article 24 protects property rights.' }
  ]);
  assert.equal(th1.followUp, false, `Expected followUp=false, got retrievalQuery="${th1.retrievalQuery}"`);
  assert.equal(th1.retrievalQuery, BUG_Q);

  const th2 = resolveThread(BUG_Q, [
    { role: 'user', text: 'What are fundamental rights in Pakistan?' },
    { role: 'model', text: 'Fundamental rights are in Part II.' }
  ]);
  assert.equal(th2.followUp, false, `Expected followUp=false after rights turn`);
});

await check('1b. Bug query routes to education domain and asks institution-level clarification in Roman Urdu', async () => {
  const proc = RAGEngine.processQuery(BUG_Q);
  assert.equal(proc.domain, 'education', `Expected education domain, got ${proc.domain}`);
  assert.equal(proc.detectedLang, 'roman_urdu', `Expected roman_urdu, got ${proc.detectedLang}`);

  const ei = resolveEverydayIntent(BUG_Q);
  assert.equal(ei.ambiguous, true);
  assert.equal(ei.educationGrievance?.institutionLevel, null);

  const ask = everydayClarification(ei, 'roman_urdu');
  assert.ok(ask && /school.*college.*university/i.test(ask), 'Clarification must ask school/college/university');
  assert.ok(/rechecking|re-evaluation/i.test(ask), 'Clarification must distinguish rechecking vs formal grievance');
  assert.ok(!/[\u0600-\u06FF]/.test(ask), 'Roman Urdu clarification must not contain Urdu script');
  assert.ok(!FORBIDDEN_ART24_RE.test(ask), 'Clarification must never mention Article 24');

  const ret = await retrieveCorrected(BUG_Q, { isOnline: false, extraQuery: ei.retrievalQuery });
  assert.equal(ret.domain, 'education', `Expected gated domain=education, got ${ret.domain}`);
  assertNoBadSources(ret.chunks, 'BUG_Q retrieval');
});

await check('1c. Variant Roman Urdu query ("Mera teacher jaan boojh kar mujhe fail kar raha hai") routes cleanly', async () => {
  const q = 'Mera teacher jaan boojh kar mujhe fail kar raha hai';
  const proc = RAGEngine.processQuery(q);
  assert.equal(proc.domain, 'education');
  const ei = resolveEverydayIntent(q);
  assert.equal(ei.ambiguous, true);
  const ret = await retrieveCorrected(q, { isOnline: false, extraQuery: ei.retrievalQuery });
  assert.equal(ret.domain, 'education');
  assertNoBadSources(ret.chunks, 'Roman Urdu variant');
});

await check('4a. Strict evidence gating: neither Article 199 nor Ombudsman appears when retrieved chunks state neither', () => {
  const recheckOnly = [{
    docId: 'edu_examination',
    key: 'RE_EVALUATION_AND_RECHECKING',
    title: 'University Examination Rules',
    chunkTitle: 'Title: Re-evaluation and Rechecking of Answer Scripts',
    jurisdiction: 'Pakistan (Federal & Provincial)',
    text: 'Title: Re-evaluation and Rechecking of Answer Scripts\nMost universities allow students to apply for rechecking and/or re-evaluation of their answer scripts through the Controller of Examinations.'
  }];
  const out = composeOwnedModelAnswer(
    'My professor gave me unfair marking out of personal grudge. What can I do?',
    recheckOnly, 'en', 'education', 'beginner'
  );
  assert.ok(!/\barticle\s*199\b/i.test(out), `Article 199 must not appear without supporting chunk: ${out}`);
  assert.ok(!/\bombudsman\b|\bmohtasib\b/i.test(out), `Ombudsman must not appear without supporting chunk: ${out}`);
});

await check('4b. Strict evidence gating: only Article 199 appears when chunk states Article 199 without Ombudsman', () => {
  const art199Only = [{
    docId: 'edu_examination',
    key: 'EXAMINATION_GRIEVANCE_AND_APPEAL',
    title: 'University Examination Rules',
    chunkTitle: 'Title: Examination Grievance Redressal and Appeal',
    jurisdiction: 'Pakistan (Federal & Provincial)',
    text: 'Title: Examination Grievance Redressal and Appeal\nStudents may approach Controller of Examinations, Dean, Vice-Chancellor, Syndicate, or High Court via writ petition under Article 199 if tainted by illegality or mala fides.'
  }];
  const out = composeOwnedModelAnswer(
    'A private university in Pakistan is unfairly failing me and refusing re-evaluation. Where can I complain?',
    art199Only, 'en', 'education', 'beginner'
  );
  assert.ok(/\barticle\s*199\b/i.test(out), 'Expected Article 199 when explicitly present in retrieved evidence');
  assert.ok(!/\bombudsman\b|\bmohtasib\b/i.test(out), `Ombudsman must not appear without Ombudsman chunk: ${out}`);
});

await check('4c. Strict evidence gating: only Ombudsman appears when chunk states Ombudsman without Article 199', () => {
  const ombudsmanOnly = [{
    docId: 'edu_discipline_grievance',
    key: 'GRIEVANCE_REDRRESSAL',
    title: 'Student Discipline and Grievance',
    chunkTitle: 'Title: Student Grievance Redressal Mechanisms',
    jurisdiction: 'Pakistan (Federal & Provincial)',
    text: 'Title: Student Grievance Redressal Mechanisms\nDepartmental Head, Dean, Grievance Committee, Vice-Chancellor. External: if internal mechanisms fail, students may approach the Ombudsman or HEC as appropriate.'
  }];
  const out = composeOwnedModelAnswer(
    'My professor gave me unfair marking out of personal grudge. What can I do?',
    ombudsmanOnly, 'en', 'education', 'beginner'
  );
  assert.ok(/\bombudsman\b/i.test(out), 'Expected Ombudsman when explicitly present in retrieved evidence');
  assert.ok(!/\barticle\s*199\b/i.test(out), `Article 199 must not appear without Article 199 chunk: ${out}`);
});

console.log('\n--- End-to-end HTTP /api/ai/chat verification (offline deterministic runtime) ---');

const TEST_PORT = 4397;
const serverChild = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.js')], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    PORT: String(TEST_PORT),
    AI_PROVIDER: 'insaaf',
    INSAF_MODEL_PROVIDER: 'deterministic'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

try {
  await waitForHealth(TEST_PORT);

  await check('E2E-1a. Exact original Roman Urdu query standalone -> Roman Urdu institution clarification, education domain, no Article 24', async () => {
    const r = await httpPostChat(TEST_PORT, { userQuery: BUG_Q, history: [], preferredLanguage: 'en' });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'clarify', `Expected clarify action, got ${r.action}`);
    assert.equal(r.evidence?.domain, 'education', `Expected education domain, got ${r.evidence?.domain}`);
    assert.ok(/school|college|university/i.test(r.text), 'Must ask for institution level');
    assert.ok(!/[\u0600-\u06FF]/.test(r.text), 'Must remain Roman Urdu (no Urdu script)');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text), 'Must NOT mention Article 24');
    assert.ok(!FORBIDDEN_CONSUMER_RE.test(r.text), 'Must NOT mention Consumer Protection');
    assert.ok(!FORBIDDEN_HARASSMENT_RE.test(r.text), 'Must NOT trigger sexual harassment');
    assertNoBadSources(r.sources, 'E2E-1a');
  });

  await check('E2E-1b. Exact original Roman Urdu query AFTER unrelated property-rights question -> still education clarification, ZERO Article 24', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: BUG_Q,
      history: [
        { role: 'user', text: 'What are my property rights in Pakistan?' },
        { role: 'model', text: 'Under Article 24 of the Constitution of Pakistan, no person shall be deprived of property save in accordance with law.' }
      ],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'clarify', `Expected clarify action, got ${r.action}`);
    assert.equal(r.evidence?.domain, 'education', `Expected education domain, got ${r.evidence?.domain}`);
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text), `Article 24 leaked after property turn: ${r.text.slice(0, 200)}`);
    assertNoBadSources(r.sources, 'E2E-1b');
  });

  await check('E2E-1c. Follow-up naming public university resolves clarification into grounded Roman Urdu university grievance answer', async () => {
    const clar = await httpPostChat(TEST_PORT, { userQuery: BUG_Q, history: [], preferredLanguage: 'en' });
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'Public university hai Lahore mein, semester exam mein teacher ne jaan boojh kar fail kiya hai',
      history: [
        { role: 'user', text: BUG_Q },
        { role: 'model', text: clar.text }
      ],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer', `Expected answer on follow-up, got ${r.action}`);
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0, 'Expected verified education sources');
    assert.ok(/rechecking|re-evaluation/i.test(r.text), 'Must distinguish rechecking/re-evaluation');
    assert.ok(/Controller of Examinations|Head of Department|Dean|Vice-Chancellor/i.test(r.text), 'Must name university grievance authorities');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assertNoBadSources(r.sources, 'E2E-1c');
  });

  await check('E2E-2. English unfair marking complaint (professor personal grudge) -> education grievance, NO student-cheating unfair-means, consumer, or Article 24', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'My professor gave me unfair marking out of personal grudge. What can I do?',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education', `Expected education domain, got ${r.evidence?.domain}`);
    assert.ok(r.sources.length > 0, 'Expected grounded education sources');
    assert.ok(/rechecking|re-evaluation/i.test(r.text), 'Must distinguish rechecking vs re-evaluation');
    assert.ok(/Head of Department|Dean|Controller of Examinations|Vice-Chancellor|Grievance/i.test(r.text), 'Must include formal grievance ladder');
    assert.ok(!/Unfair\s+Means\s+and\s+Examination\s+Malpractice|unfair\s+advantage|disrupts\s+the\s+examination/i.test(r.text), 'Student-cheating unfair-means text must NOT appear for professor unfair marking');
    for (const s of r.sources) {
      assert.ok(!/UNFAIR_MEANS_AND_MALPRACTICE|PAPER_LEAK_AND_IRREGULARITIES/i.test(`${s.key || ''} ${s.title || ''}`),
        `Unrelated exam cheating/leak source cited: ${JSON.stringify(s)}`);
    }
    assert.ok(!FORBIDDEN_CONSUMER_RE.test(r.text), 'Consumer protection hijacked professor marking query');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text), 'Article 24 leaked');
    assert.ok(!FORBIDDEN_HARASSMENT_RE.test(r.text), 'Sexual harassment leaked');
    assert.ok(!FORBIDDEN_ODL_RE.test(r.text), 'HEC ODL policy should not be universally applied');
    assertNoBadSources(r.sources, 'E2E-2');
  });

  await check('E2E-3. University result withheld without hearing/notice -> due process + grievance, preserves M8', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'My university withheld my result without any hearing or notice. What are my rights?',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0);
    assert.ok(/due process|show-?cause|written notice|hearing|procedural irregularity/i.test(r.text), 'Must explain due-process / notice rights');
    assert.ok(/appeal|Vice-Chancellor|Syndicate|Grievance|Controller of Examinations/i.test(r.text), 'Must mention appeal / grievance channel');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assertNoBadSources(r.sources, 'E2E-3');
  });

  await check('E2E-4. Rechecking request -> distinguishes rechecking vs re-evaluation, no universal deadline claimed', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'How can I apply for rechecking of marks in my university exam?',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0);
    assert.ok(/rechecking/i.test(r.text) && /re-evaluation/i.test(r.text), 'Must distinguish rechecking and re-evaluation');
    assert.ok(/Controller of Examinations/i.test(r.text), 'Must name Controller of Examinations');
    assert.ok(/vary by university|varies by|own university/i.test(r.text), 'Must qualify that deadlines/fees vary by university');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assertNoBadSources(r.sources, 'E2E-4');
  });

  await check('E2E-5. Private university grievance -> distinguishes public vs private remedies, no ODL hijack, no Article 24', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'A private university in Pakistan is unfairly failing me and refusing re-evaluation. Where can I complain?',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0);
    assert.ok(/private university/i.test(r.text), 'Must explicitly address private university status');
    assert.ok(/charter|statutes|narrower|statutory/i.test(r.text), 'Must qualify external writ/Ombudsman limits for private universities');
    assert.ok(/Controller of Examinations|Dean|Vice-Chancellor|Grievance/i.test(r.text));
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assert.ok(!FORBIDDEN_ODL_RE.test(r.text), 'Must not universally cite HEC ODL policy');
    assertNoBadSources(r.sources, 'E2E-5');
  });

  await check('E2E-6. School teacher misconduct -> education domain, explicit school corpus gap, Student Examination Rights source only (no paper-leak / uni-discipline noise)', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'My school teacher is unfairly failing my child out of personal dushmani',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education', `Expected education domain, got ${r.evidence?.domain}`);
    assert.ok(/corpus gap|does not index provincial school|not index/i.test(r.text), 'Must keep school-level corpus gap explicit');
    assert.ok(/Principal|school management/i.test(r.text), 'Must mention internal school Principal/Management step');
    assert.ok(/vary by board|varies by board/i.test(r.text), 'Must qualify BISE rules as varying by board');
    assert.ok(!/\b15\s+days\b/i.test(r.text), 'Must NOT present 15-day BISE deadline as universal rule');
    assert.ok(!/Paper Leak|Unfair Means|Right to Appeal Disciplinary/i.test(r.text), 'Must NOT list unrelated paper-leak or university disciplinary sources in school answer');
    assert.ok(r.sources.some(s => /STUDENT_EXAMINATION_RIGHTS|Student Rights in Examinations/i.test(`${s.key || ''} ${s.title || ''} ${s.section || ''}`)),
      `Expected STUDENT_EXAMINATION_RIGHTS source, got: ${JSON.stringify(r.sources)}`);
    for (const s of r.sources) {
      assert.ok(!/PAPER_LEAK_AND_IRREGULARITIES|UNFAIR_MEANS_AND_MALPRACTICE|RIGHT_TO_APPEAL/i.test(`${s.key || ''} ${s.title || ''}`),
        `Unrelated school footer source: ${JSON.stringify(s)}`);
    }
    assert.ok(!/\barticle\s*(?:8|11|24)\b|forced\s+labour|slavery/i.test(r.text), 'Must NOT retrieve Articles 8/11/24');
    assert.ok(!FORBIDDEN_HARASSMENT_RE.test(r.text), 'Must NOT trigger sexual harassment');
    assertNoBadSources(r.sources, 'E2E-6');
  });

  await check('E2E-7. University discrimination allegation -> education grievance escalation, NO generic student overview or harassment hijack', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'University teacher is discriminating against me in grading because of personal grudge',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0);
    assert.ok(/rechecking|re-evaluation/i.test(r.text), 'Must distinguish score review');
    assert.ok(/Head of Department|Dean|Grievance Committee|Vice-Chancellor/i.test(r.text), 'Must provide formal grievance ladder');
    assert.ok(!/Students in Pakistan have protections under their university's own regulations and HEC policies\. These usually cover fair treatment, a written disciplinary process, protection from harassment, fee and refund rules/i.test(r.text),
      'Must NOT fall back to generic student overview boilerplate');
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assert.ok(!FORBIDDEN_HARASSMENT_RE.test(r.text));
    assert.ok(!FORBIDDEN_CONSUMER_RE.test(r.text));
    assertNoBadSources(r.sources, 'E2E-7');
  });

  await check('E2E-8. College exam failure -> BISE vs affiliating university distinction, NO HEC sign-in/sign-up or degree-attestation leakage', async () => {
    const r = await httpPostChat(TEST_PORT, {
      userQuery: 'My college teacher unfairly failed me in exam, what can I do?',
      history: [],
      preferredLanguage: 'en'
    });
    assert.equal(r.status, 200);
    assert.equal(r.action, 'answer');
    assert.equal(r.evidence?.domain, 'education');
    assert.ok(r.sources.length > 0);
    assert.ok(/BISE/i.test(r.text) && /affiliating university/i.test(r.text), 'Must distinguish BISE board vs affiliating university');
    assert.ok(!/Sign-in|Sign-up|Personal Details|Degree Details|attestation of degree/i.test(r.text),
      `Irrelevant HEC sign-in/degree-attestation text leaked: ${r.text}`);
    assert.ok(!/\b15\s+days\b/i.test(r.text), 'Must NOT present 15-day BISE deadline as universal rule');
    for (const s of r.sources) {
      assert.ok(!/hec_student_support_programs|SIGN_IN_SIGN_UP|HYDERABAD_SPECIFIC_RESOURCES|PAPER_LEAK|UNFAIR_MEANS/i.test(`${s.docId || ''} ${s.key || ''} ${s.title || ''}`),
        `Irrelevant college exam source cited: ${JSON.stringify(s)}`);
    }
    assert.ok(!FORBIDDEN_ART24_RE.test(r.text));
    assertNoBadSources(r.sources, 'E2E-8');
  });
} finally {
  serverChild.kill();
}

console.log(`\n=== Education Routing Suite: ${passed} PASS / ${failed} FAIL ===\n`);
if (failed > 0) process.exit(1);
