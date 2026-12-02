/**
 * Frontend Student Rights Agent history normalization & request contract tests.
 * Run: npx tsx tests/unit/testStudentHistory.ts
 */
import assert from 'node:assert/strict';
import {
  STUDENT_MAX_HISTORY_ITEM_LENGTH,
  askStudentRightsAgent,
  normalizeStudentHistory,
} from '../../src/services/aiRuntime';
import { validateStudentAgentInput } from '../../server/studentAgent.js';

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

await test('empty and nullish history normalize to empty array without error', async () => {
  assert.deepEqual(normalizeStudentHistory([]), []);
  assert.deepEqual(normalizeStudentHistory(undefined), []);
  assert.deepEqual(normalizeStudentHistory(null), []);
});

await test('missing text, whitespace turns, non-objects, and invalid object types never produce [object Object]', async () => {
  const dirty = [
    null,
    undefined,
    'raw-string-item',
    ['nested-array'],
    { role: 'user' },
    { role: 'model', text: '' },
    { role: 'user', content: '   \n\t  ' },
    { role: 'user', content: 12345 },
    { role: 'model', content: { foo: 'bar' } },
    { role: 'agent', text: 'Valid earlier reply from agent' },
    { role: 'user', text: 'Valid student question about MUET fee refund' },
  ];

  const clean = normalizeStudentHistory(dirty);
  assert.equal(clean.length, 2);
  assert.deepEqual(clean[0], { role: 'model', content: 'Valid earlier reply from agent' });
  assert.deepEqual(clean[1], { role: 'user', content: 'Valid student question about MUET fee refund' });
  assert.ok(!JSON.stringify(clean).includes('[object Object]'));
});

await test('overlong (>8000 char) history turns are safely bounded <= 8000 while keeping start & end facts', async () => {
  const startFact = 'START_FACT: Student withdrew at Sindh University on 5 Sept.';
  const endFact = 'END_FACT: Challan Rs. 64,000 paid on 1 Sept.';
  const huge = `${startFact} ${'clause '.repeat(1800)} ${endFact}`;
  assert.ok(huge.length > STUDENT_MAX_HISTORY_ITEM_LENGTH);

  const clean = normalizeStudentHistory([{ role: 'assistant', text: huge }]);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].role, 'model');
  assert.ok(clean[0].content.length <= STUDENT_MAX_HISTORY_ITEM_LENGTH);
  assert.ok(clean[0].content.includes(startFact));
  assert.ok(clean[0].content.includes(endFact));
});

await test('long multi-turn conversations preserve initial case context and recent turns', async () => {
  const turns = Array.from({ length: 24 }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'agent',
    text: idx === 0 ? 'CASE_ORIGIN: Punjab University show-cause notice Rs 50,000' : `Follow-up turn ${idx}`,
  }));

  const clean = normalizeStudentHistory(turns, { maxItems: 10 });
  assert.equal(clean.length, 10);
  assert.equal(clean[0].role, 'user');
  assert.equal(clean[0].content, 'CASE_ORIGIN: Punjab University show-cause notice Rs 50,000');
  assert.equal(clean[clean.length - 1].content, 'Follow-up turn 23');
});

await test('askStudentRightsAgent sends strictly backend-valid history JSON across edge inputs', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  let capturedBody: Record<string, unknown> | null = null;

  try {
    (globalThis as { window?: unknown }).window = undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          reply: 'Follow HEC National Fee Refund Policy rules.',
          followUpQuestions: ['When did classes begin?'],
          caseSummary: {
            issueCategory: 'Fee Refund',
            summary: 'Student requested refund.',
            institution: 'Punjab University',
            jurisdiction: 'Punjab',
            urgency: 'medium',
            applicableForums: ['Registrar'],
            documentsNeeded: ['Fee Challan'],
            keyFacts: ['Withdrew in week 1'],
            missingFacts: ['Class start date'],
            practicalNextSteps: ['Submit written application'],
          },
          draftSuggestion: { needed: true, title: 'Refund Application', category: 'academic', requestText: 'Draft fee refund request.' },
          actions: ['draft', 'library'],
          sources: [],
          isLiveGemini: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const dirtyHistory = [
      { role: 'user', text: 'I need a fee refund from Punjab University.' },
      { role: 'agent', text: 'X'.repeat(10500) },
      { role: 'user', content: { bad: 'object' } },
      { role: 'model', text: '' },
    ];

    const res = await askStudentRightsAgent('Can you draft the complaint?', 'en', null, dirtyHistory);
    assert.equal(res.reply, 'Follow HEC National Fee Refund Policy rules.');
    assert.ok(capturedBody !== null);
    assert.equal(
      validateStudentAgentInput(capturedBody),
      null,
      'Payload sent by askStudentRightsAgent must always pass strict backend validation'
    );
    const sentHistory = capturedBody.history as Array<{ role: string; content: string }>;
    assert.equal(sentHistory.length, 2);
    assert.equal(sentHistory[0].role, 'user');
    assert.equal(sentHistory[1].role, 'model');
    assert.ok(sentHistory[1].content.length <= 8000);
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

await test('askStudentRightsAgent diagnoses HTML/non-JSON 200 responses clearly and handles wrapped/alternate payloads', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  try {
    (globalThis as { window?: unknown }).window = undefined;

    // 1. HTML response on HTTP 200 (e.g. cold-start splash / proxy fallback)
    globalThis.fetch = (async () =>
      new Response('<!doctype html><html><body>Loading...</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })) as unknown as typeof fetch;

    await assert.rejects(
      () => askStudentRightsAgent('test'),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('HTML page instead of JSON') &&
        (err as { code?: string }).code === 'INVALID_AGENT_NON_JSON'
    );

    // 2. Array-wrapped valid payload with nested object reply.text
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ reply: { text: 'Grounded student answer' }, actions: ['draft'], sources: [] }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const okRes = await askStudentRightsAgent('test');
    assert.equal(okRes.reply, 'Grounded student answer');

    // 3. Valid JSON missing any reply field includes keys diagnostic
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: 'ok', details: 'none' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    await assert.rejects(
      () => askStudentRightsAgent('test'),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('received keys: status, details') &&
        (err as { code?: string }).code === 'INVALID_AGENT_RESPONSE'
    );
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
