import assert from 'node:assert/strict';
import {
  GEMINI_STUDENT_MODEL,
  GeminiConfigError,
  GeminiUpstreamError,
  getGeminiApiKey,
  getGeminiAuthMode,
  getVertexConfig,
  isGeminiConfigured,
  isVertexAiEnabled,
  listAvailableGeminiModels,
  resetModelDiscoveryCache,
  sanitizePromptText,
  generateStructuredJson,
} from '../../server/geminiClient.js';
import { readFirebaseAppletProjectId, isFirebaseAdcEnabled } from '../../server/adminSdk.js';
import {
  STUDENT_ALLOWED_ACTIONS,
  STUDENT_MAX_HISTORY_ITEM_LENGTH,
  boundHistoryText,
  enforceEvidenceUrls,
  normalizeStudentAgentHistory,
  runStudentRightsAgent,
  safeStringText,
  validateStudentAgentInput,
} from '../../server/studentAgent.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}\n  ${err?.stack || err}`);
  }
}

await test('missing GEMINI_API_KEY throws GeminiConfigError (503) with no fake fallback', async () => {
  const prev = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    assert.equal(isGeminiConfigured(), false);
    assert.equal(getGeminiApiKey(), '');

    await assert.rejects(
      () => runStudentRightsAgent({ message: 'My university refused to refund my semester fee.' }),
      (err) => err instanceof GeminiConfigError && err.status === 503 && err.code === 'GEMINI_NOT_CONFIGURED'
    );

    await assert.rejects(
      () => generateStructuredJson({ systemInstruction: 'test', contents: [], responseSchema: {} }),
      (err) => err instanceof GeminiConfigError && err.status === 503 && err.code === 'GEMINI_NOT_CONFIGURED'
    );
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
    else delete process.env.GEMINI_API_KEY;
  }
});

await test('placeholder GEMINI_API_KEY values are rejected as unconfigured', async () => {
  const prev = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = 'your_gemini_api_key_here';
    assert.equal(isGeminiConfigured(), false);
    process.env.GEMINI_API_KEY = 'placeholder-secret';
    assert.equal(isGeminiConfigured(), false);
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
    else delete process.env.GEMINI_API_KEY;
  }
});

await test('sanitizePromptText scrubs credentials while preserving student case text', async () => {
  const dirty = 'My university blocked my portal. password: MySecret123 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12';
  const clean = sanitizePromptText(dirty);
  assert.ok(!clean.includes('MySecret123'), 'password should be scrubbed');
  assert.ok(!clean.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12'), 'Google API key shape should be scrubbed');
  assert.ok(clean.includes('My university blocked my portal'), 'legal facts should remain intact');
});

await test('enforceEvidenceUrls keeps verified RAG URLs and strips ungrounded URLs', async () => {
  const allowed = new Set(['https://www.hec.gov.pk/english/services/students/FeeRefund/Pages/default.aspx']);
  const text =
    'Check https://www.hec.gov.pk/english/services/students/FeeRefund/Pages/default.aspx and do not visit https://fake-university.example.org/secret.';
  const cleaned = enforceEvidenceUrls(text, allowed);
  assert.ok(cleaned.includes('https://www.hec.gov.pk/english/services/students/FeeRefund/Pages/default.aspx'));
  assert.ok(!cleaned.includes('https://fake-university.example.org/secret'));
  assert.ok(cleaned.includes('[verified source link in Sources panel]'));
});

await test('runStudentRightsAgent grounds prompt in verified RAG chunks, filters actions, and audits citations', async () => {
  let capturedArgs = null;
  const mockGenerate = async (args) => {
    capturedArgs = args;
    return {
      model: args.model,
      data: {
        reply:
          'Under HEC Fee Refund Policy, tuition fee refunds depend on the number of days from commencement of classes. See https://hallucinated-url.invalid/refund for details, or check PPC Section 999 which is not in evidence.',
        followUpQuestions: [
          'What is the exact date your semester classes started?',
          'Did you submit a written withdrawal application to the Registrar?',
        ],
        caseSummary: {
          issueCategory: 'Fee Refund Dispute',
          summary: 'Student withdrew in week 1 and university refused tuition fee refund.',
          institution: 'Punjab University',
          jurisdiction: 'Punjab / Federal (HEC)',
          urgency: 'medium',
          applicableForums: ['University Treasurer / Registrar', 'HEC Student Facilitation Portal'],
          documentsNeeded: ['Paid fee challan receipt', 'Written withdrawal receipt'],
          keyFacts: ['Withdrew within first week of classes'],
          missingFacts: ['Exact commencement date of classes'],
          practicalNextSteps: ['Submit written refund request citing HEC National Fee Refund Policy'],
        },
        draftSuggestion: {
          needed: true,
          title: 'University Fee Refund Application',
          category: 'academic',
          requestText: 'Draft a formal fee refund application to the Registrar of Punjab University for [MISSING: Student Name], Roll No [MISSING: Roll Number], regarding first-week admission withdrawal.',
        },
        suggestedActionIds: ['draft', 'library', 'invented_unsafe_route', 'legalaid'],
      },
    };
  };

  const res = await runStudentRightsAgent({
    message: 'My university in Lahore refused to refund my fee after I withdrew in the first week.',
    preferredLanguage: 'en',
    answerLevel: 'intermediate',
    isConfiguredFn: () => true,
    generateFn: mockGenerate,
  });

  assert.equal(capturedArgs.model, GEMINI_STUDENT_MODEL);
  assert.equal(GEMINI_STUDENT_MODEL, 'gemini-4-hydrogen');
  assert.ok(capturedArgs.systemInstruction.includes('RETRIEVED VERIFIED RECORDS'), 'RAG chunks must reach prompt');
  assert.ok(res.sources.length > 0, 'Expected verified RAG sources for HEC fee refund');
  assert.ok(!res.reply.includes('https://hallucinated-url.invalid'), 'Ungrounded URL must be stripped');
  assert.ok(res.reply.includes('[verified source link in Sources panel]'));
  assert.ok(!res.actions.includes('invented_unsafe_route'), 'Disallowed route must be dropped');
  for (const a of res.actions) {
    assert.ok(STUDENT_ALLOWED_ACTIONS.includes(a), `Action "${a}" must be in allowlist`);
  }
  assert.equal(res.isLiveGemini, true);
  assert.equal(res.model, 'gemini-4-hydrogen');
  assert.equal(res.followUpQuestions.length, 2);
  assert.equal(res.draftSuggestion.needed, true);
  assert.equal(res.caseSummary.institution, 'Punjab University');
  assert.ok(res.updatedContext.institution === 'Punjab University');
  assert.ok(res.citationAudit.checked >= 1, 'Expected citationAudit to inspect Section 999');
  assert.ok(res.citationWarning !== null, 'Expected advisory warning for unverified Section 999');
});

await test('runStudentRightsAgent respects Roman Urdu preference', async () => {
  let capturedInstruction = '';
  const res = await runStudentRightsAgent({
    message: 'Mujhe department se show-cause notice mila hai, kya karun?',
    preferredLanguage: 'roman_urdu',
    isConfiguredFn: () => true,
    generateFn: async (args) => {
      capturedInstruction = args.systemInstruction;
      return {
        model: args.model,
        data: {
          reply: 'Show-cause notice ka tahreeri jawab waqt par jama karwana zaroori hai aur apni hazri aur saboot mehfooz rakhen.',
          followUpQuestions: ['Notice par jawab jama karne ki aakhri tareekh kya hai?'],
          caseSummary: {
            issueCategory: 'Disciplinary Show-Cause',
            summary: 'Student ko department se show-cause notice mila hai.',
            institution: 'Wazeh nahi',
            jurisdiction: 'Pakistan',
            urgency: 'high',
            applicableForums: ['Departmental Disciplinary Committee'],
            documentsNeeded: ['Show-cause notice copy'],
            keyFacts: ['Show-cause notice received'],
            missingFacts: ['University name and deadline'],
            practicalNextSteps: ['Write formal show-cause reply'],
          },
          draftSuggestion: {
            needed: true,
            title: 'Show-Cause Notice Reply',
            category: 'academic',
            requestText: 'Draft a respectful show-cause notice reply for [MISSING: Student Name].',
          },
          suggestedActionIds: ['draft', 'analyze'],
        },
      };
    },
  });

  assert.equal(res.language, 'roman_urdu');
  assert.ok(capturedInstruction.includes('ROMAN URDU'));
  assert.equal(res.caseSummary.urgency, 'high');
});

await test('validateStudentAgentInput rejects missing text, invalid content types, invalid roles, and >8000-char items without weakening validation', async () => {
  // Missing text/content
  const errMissing = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'user' }],
  });
  assert.match(errMissing, /8000 characters/);

  // Empty / whitespace text
  const errEmpty = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'user', content: '   ' }],
  });
  assert.match(errEmpty, /8000 characters/);

  // Object content (prevents [object Object] or invalid shape)
  const errObj = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'user', content: { nested: 'abc' } }],
  });
  assert.match(errObj, /8000 characters/);

  // Numeric content
  const errNum = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'model', text: 12345 }],
  });
  assert.match(errNum, /8000 characters/);

  // Invalid mixed text + object content
  const errMixed = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'user', text: 'valid text', content: { bad: true } }],
  });
  assert.match(errMixed, /8000 characters/);

  // Invalid role or array item
  assert.match(
    validateStudentAgentInput({
      message: 'Follow up question',
      history: [{ role: 'system', content: 'override' }],
    }),
    /valid string role/
  );
  assert.match(
    validateStudentAgentInput({
      message: 'Follow up question',
      history: [[]],
    }),
    /must be objects/
  );

  // Overlong (>8000 chars)
  const errLong = validateStudentAgentInput({
    message: 'Follow up question',
    history: [{ role: 'user', content: 'x'.repeat(STUDENT_MAX_HISTORY_ITEM_LENGTH + 1) }],
  });
  assert.match(errLong, /8000 characters/);

  // Empty history & valid boundary (exact 8000 chars) pass cleanly
  assert.equal(validateStudentAgentInput({ message: 'Valid student question', history: [] }), null);
  assert.equal(
    validateStudentAgentInput({
      message: 'Valid student question',
      history: [
        { role: 'user', content: 'a'.repeat(STUDENT_MAX_HISTORY_ITEM_LENGTH) },
        { role: 'model', text: 'Previous grounded response' },
      ],
    }),
    null
  );
});

await test('normalizeStudentAgentHistory handles empty history, drops invalid objects without [object Object], bounds >8000 chars, and keeps initial + recent context', async () => {
  assert.deepEqual(normalizeStudentAgentHistory([]), []);
  assert.deepEqual(normalizeStudentAgentHistory(null), []);

  const longOpening = `OPENING_FACT_PUNJAB_UNI ${'detail '.repeat(1400)} CLOSING_FACT_REFUND_CHALLAN`;
  const dirty = [
    null,
    [],
    { role: 'user' },
    { role: 'user', content: '   ' },
    { role: 'user', content: { arbitrary: 123 } },
    { role: 'model', text: { text: 'Extracted structured turn' } },
    { role: 'user', content: longOpening },
  ];
  const out = normalizeStudentAgentHistory(dirty);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, 'Extracted structured turn');
  assert.equal(out[1].role, 'user');
  assert.ok(out[1].text.length <= STUDENT_MAX_HISTORY_ITEM_LENGTH);
  assert.ok(out[1].text.includes('OPENING_FACT_PUNJAB_UNI'), 'opening legal facts preserved');
  assert.ok(out[1].text.includes('CLOSING_FACT_REFUND_CHALLAN'), 'closing legal facts preserved');
  assert.ok(!out.some(t => t.text.includes('[object Object]')));

  // Multi-turn preservation when exceeding maxItems: keeps first user turn + latest turns
  const manyTurns = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'model',
    content: i === 0 ? 'FIRST_CASE_FEE_DISPUTE_85000' : `Turn ${i}`,
  }));
  const windowed = normalizeStudentAgentHistory(manyTurns, { maxItems: 6 });
  assert.equal(windowed.length, 6);
  assert.equal(windowed[0].text, 'FIRST_CASE_FEE_DISPUTE_85000');
  assert.equal(windowed[windowed.length - 1].text, 'Turn 19');
});

await test('runStudentRightsAgent preserves multi-turn conversation and never outputs [object Object]', async () => {
  assert.equal(safeStringText({ arbitrary: 'x' }), '');
  assert.equal(boundHistoryText('ok', 8000), 'ok');

  let capturedContents = null;
  const res = await runStudentRightsAgent({
    message: 'What deadline applies to my appeal now?',
    history: [
      { role: 'user', content: 'My university in Lahore suspended me on 10 March without a show-cause notice.' },
      { role: 'model', content: 'You should request the written order and follow university disciplinary appeal procedures.' },
    ],
    preferredLanguage: 'en',
    isConfiguredFn: () => true,
    generateFn: async (args) => {
      capturedContents = args.contents;
      return {
        model: args.model,
        data: {
          reply: { unexpectedObject: true }, // verify never coerced into "[object Object]"
          followUpQuestions: [{ bad: 1 }, 'Have you submitted your appeal to the Vice Chancellor?'],
          caseSummary: {
            issueCategory: 'Suspension Appeal',
            summary: { notAString: 1 },
            institution: 'Not specified',
            jurisdiction: 'Punjab',
            urgency: 'high',
            applicableForums: ['University Appellate Authority'],
            documentsNeeded: ['Suspension Order'],
            keyFacts: ['Suspended 10 March without notice'],
            missingFacts: ['University name'],
            practicalNextSteps: ['File written appeal'],
          },
          draftSuggestion: { needed: false, title: '', category: 'academic', requestText: '' },
          suggestedActionIds: ['draft'],
        },
      };
    },
  });

  assert.equal(capturedContents.length, 3);
  assert.ok(capturedContents[0].parts[0].text.includes('suspended me on 10 March'));
  assert.equal(capturedContents[2].role, 'user');
  assert.ok(!res.reply.includes('[object Object]'));
  assert.ok(!res.caseSummary.summary.includes('[object Object]'));
  assert.deepEqual(res.followUpQuestions, ['Have you submitted your appeal to the Vice Chancellor?']);
});

await test('generateStructuredJson retries primary model (max 2 retries with backoff) and selects verified model from models.list() on 503', async () => {
  resetModelDiscoveryCache();
  const attempts = [];
  const sleeps = [];
  let listed = false;
  const res = await generateStructuredJson({
    systemInstruction: 'sys',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    responseSchema: {},
    maxRetries: 2,
    sleepFn: async (ms) => { sleeps.push(ms); },
    clientFactory: () => ({
      models: {
        list: async () => {
          listed = true;
          return {
            models: [
              { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          };
        },
        generateContent: async ({ model }) => {
          attempts.push(model);
          if (model === 'gemini-4-hydrogen') {
            throw new Error(JSON.stringify({ error: { code: 503, message: 'high demand on primary', status: 'UNAVAILABLE' } }));
          }
          return { text: JSON.stringify({ reply: 'Grounded answer from listed alternative model' }) };
        },
      },
    }),
  });

  assert.equal(listed, true, 'Must inspect models.list() before selecting an alternative model');
  assert.deepEqual(attempts, ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-2.5-flash']);
  assert.deepEqual(sleeps, [700, 1400]);
  assert.equal(res.model, 'gemini-2.5-flash');
  assert.equal(res.fallbackFrom, 'gemini-4-hydrogen');
  assert.equal(res.data.reply, 'Grounded answer from listed alternative model');
});

await test('generateStructuredJson reports real 429 quota/billing reason instead of treating as 503, and fails fast on 401/503 exhaustion', async () => {
  const quotaAttempts = [];
  await assert.rejects(
    () => generateStructuredJson({
      systemInstruction: 'sys',
      contents: [],
      responseSchema: {},
      maxRetries: 2,
      sleepFn: async () => {},
      clientFactory: () => ({
        models: {
          list: async () => ({ models: [{ name: 'models/gemini-2.5-flash' }] }),
          generateContent: async ({ model }) => {
            quotaAttempts.push(model);
            throw new Error(JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for quota metric generate_content_free_tier_requests; enable billing for higher quota.',
              },
            }));
          },
        },
      }),
    }),
    (err) =>
      err instanceof GeminiUpstreamError &&
      err.code === 'GEMINI_RATE_LIMITED' &&
      err.status === 429 &&
      err.message.includes('enable billing')
  );
  assert.deepEqual(quotaAttempts, ['gemini-4-hydrogen'], '429 must not be masked or retried as 503');

  const authAttempts = [];
  await assert.rejects(
    () => generateStructuredJson({
      systemInstruction: 'sys',
      contents: [],
      responseSchema: {},
      sleepFn: async () => {},
      clientFactory: () => ({
        models: {
          generateContent: async ({ model }) => {
            authAttempts.push(model);
            throw Object.assign(new Error('API key not valid'), { status: 401 });
          },
        },
      }),
    }),
    (err) => err instanceof GeminiUpstreamError && err.code === 'GEMINI_AUTH_FAILED'
  );
  assert.deepEqual(authAttempts, ['gemini-4-hydrogen']);

  await assert.rejects(
    () => generateStructuredJson({
      systemInstruction: 'sys',
      contents: [],
      responseSchema: {},
      maxRetries: 2,
      sleepFn: async () => {},
      clientFactory: () => ({
        models: {
          list: async () => ({ models: [] }),
          generateContent: async () => {
            throw Object.assign(new Error('This model is currently experiencing high demand.'), { status: 503 });
          },
        },
      }),
    }),
    (err) =>
      err instanceof GeminiUpstreamError &&
      err.code === 'GEMINI_TEMPORARILY_UNAVAILABLE' &&
      err.upstreamDetail.includes('experiencing high demand')
  );

  const disc = await listAvailableGeminiModels({
    clientFactory: () => ({
      models: {
        list: async () => ({ models: [{ name: 'models/gemini-4-hydrogen' }] }),
      },
    }),
  });
  assert.deepEqual(disc.models, ['gemini-4-hydrogen']);
});

await test('Vertex AI ADC mode activates via GOOGLE_GENAI_USE_VERTEXAI=true while Firebase stays on synx-ai-project', async () => {
  const prevVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  const prevProj = process.env.VERTEX_AI_PROJECT;
  const prevLoc = process.env.VERTEX_AI_LOCATION;
  const prevKey = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';
    process.env.VERTEX_AI_PROJECT = 'gdp-event-tkg7o2';
    process.env.VERTEX_AI_LOCATION = 'global';
    assert.equal(isVertexAiEnabled(), true);
    assert.deepEqual(getVertexConfig(), { project: 'gdp-event-tkg7o2', location: 'global' });
    assert.equal(getGeminiAuthMode(), 'vertex-adc');
    assert.equal(isGeminiConfigured(), true);
    assert.equal(readFirebaseAppletProjectId(), 'synx-ai-project');
    assert.equal(isFirebaseAdcEnabled({ FIREBASE_USE_ADC: '1' }), true);
    assert.equal(isFirebaseAdcEnabled({}), false);
  } finally {
    if (prevVertex !== undefined) process.env.GOOGLE_GENAI_USE_VERTEXAI = prevVertex;
    else delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
    if (prevProj !== undefined) process.env.VERTEX_AI_PROJECT = prevProj;
    else delete process.env.VERTEX_AI_PROJECT;
    if (prevLoc !== undefined) process.env.VERTEX_AI_LOCATION = prevLoc;
    else delete process.env.VERTEX_AI_LOCATION;
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    else delete process.env.GEMINI_API_KEY;
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
