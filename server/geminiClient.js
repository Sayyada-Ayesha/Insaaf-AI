/**
 * server/geminiClient.js — Server-only official @google/genai wrapper.
 *
 * Rules enforced here:
 * - Reads GEMINI_API_KEY strictly from server environment (never client-side).
 * - Never falls back to fabricated responses when GEMINI_API_KEY is missing.
 * - Uses model ID 'gemini-4-hydrogen' with default sampling parameters per SDK rules.
 */
import { GoogleGenAI, Type } from '@google/genai';

export const GEMINI_STUDENT_MODEL =
  process.env.VERTEX_AI_MODEL || process.env.GEMINI_STUDENT_MODEL || 'gemini-4-hydrogen';

const PROHIBITED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

// Paid-tier models must never be silently selected without explicit user paid-key flow.
const PAID_ONLY_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-3-pro-image',
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-lite-image',
  'gemini-omni-1.2-flash',
  'genie-4',
  'lyria-3-clip-preview',
  'lyria-3-pro-preview',
]);

// Preferred free-tier text model candidates in priority order; only used if confirmed by ai.models.list().
const PREFERRED_FREE_TEXT_CANDIDATES = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
];

export class GeminiConfigError extends Error {
  constructor(message = 'GEMINI_API_KEY is not configured on the server.') {
    super(message);
    this.name = 'GeminiConfigError';
    this.code = 'GEMINI_NOT_CONFIGURED';
    this.status = 503;
  }
}

export class GeminiUpstreamError extends Error {
  constructor(
    message,
    {
      status = 502,
      code = 'GEMINI_UPSTREAM_ERROR',
      upstreamStatus = null,
      upstreamDetail = null,
      attempts = [],
    } = {}
  ) {
    super(message);
    this.name = 'GeminiUpstreamError';
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
    this.upstreamDetail = upstreamDetail;
    this.attempts = attempts;
  }
}

export function isVertexAiEnabled(env = process.env) {
  const raw = String(env.GOOGLE_GENAI_USE_VERTEXAI || '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function getVertexConfig(env = process.env) {
  const project = String(env.VERTEX_AI_PROJECT || env.GOOGLE_CLOUD_PROJECT || 'gdp-event-tkg7o2').trim();
  const location = String(env.VERTEX_AI_LOCATION || env.GOOGLE_CLOUD_LOCATION || 'global').trim();
  return { project, location };
}

export function getGeminiApiKey() {
  const raw = String(process.env.GEMINI_API_KEY || '').trim();
  if (!raw || /^(your[-_]|replace[-_]|placeholder|changeme|none|null|undefined)/i.test(raw)) {
    return '';
  }
  return raw;
}

export function getGeminiAuthMode(env = process.env) {
  if (isVertexAiEnabled(env)) {
    const { project, location } = getVertexConfig(env);
    return project && location ? 'vertex-adc' : 'unconfigured';
  }
  return getGeminiApiKey() ? 'api-key' : 'unconfigured';
}

export function isGeminiConfigured() {
  return getGeminiAuthMode() !== 'unconfigured';
}

function createGeminiClient({ clientFactory = null } = {}) {
  if (clientFactory) return clientFactory();
  if (isVertexAiEnabled()) {
    const { project, location } = getVertexConfig();
    if (!project || !location) {
      throw new GeminiConfigError(
        'Vertex AI mode is enabled (GOOGLE_GENAI_USE_VERTEXAI=true) but VERTEX_AI_PROJECT or VERTEX_AI_LOCATION is missing.'
      );
    }
    return new GoogleGenAI({
      vertexai: true,
      project,
      location,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new GeminiConfigError(
      'GEMINI_API_KEY is not configured on the server (and Vertex AI mode is not enabled). Add GEMINI_API_KEY or set GOOGLE_GENAI_USE_VERTEXAI=true to enable the live Student Rights AI Agent.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Strip credential/secret-shaped values before sending text to an external LLM or returning errors.
 */
export function sanitizePromptText(text) {
  return String(text || '')
    .replace(/\b(?:AIza[0-9A-Za-z\-_]{20,}|sk-[0-9A-Za-z\-_]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(password|passcode|otp|pin|secret|api[_-]?key|token)\s*[:=]\s*\S+/gi, '$1: [REDACTED]')
    .trim();
}

function parseUpstreamErrorInfo(err) {
  let rawStatus = Number(err?.status ?? err?.code ?? err?.response?.status) || null;
  let apiStatus = typeof err?.statusText === 'string' ? err.statusText : null;
  let msg = String(err?.message || err || 'Unknown Gemini API error');
  let details = err?.errorDetails ?? err?.details ?? null;

  try {
    const parsed = JSON.parse(msg);
    if (parsed?.error) {
      if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
        msg = parsed.error.message.trim();
      }
      if (!rawStatus && parsed.error.code) {
        rawStatus = Number(parsed.error.code) || null;
      }
      if (typeof parsed.error.status === 'string') {
        apiStatus = parsed.error.status;
      }
      if (parsed.error.details && !details) {
        details = parsed.error.details;
      }
    }
  } catch { /* message is already plain text */ }

  return {
    rawStatus,
    apiStatus,
    msg: sanitizePromptText(msg),
    details,
  };
}

function isRetryable503Error(err) {
  const { rawStatus, apiStatus, msg } = parseUpstreamErrorInfo(err);
  if (rawStatus === 429 || /resource_exhausted|quota|billing/i.test(`${apiStatus || ''} ${msg}`)) {
    return false;
  }
  return (
    rawStatus === 503 ||
    rawStatus === 502 ||
    rawStatus === 504 ||
    apiStatus === 'UNAVAILABLE' ||
    /unavailable|high demand|overloaded/i.test(msg)
  );
}

function isModelUnavailableError(err) {
  const { rawStatus, apiStatus, msg } = parseUpstreamErrorInfo(err);
  return (
    rawStatus === 404 ||
    apiStatus === 'NOT_FOUND' ||
    /not found|is not supported for generateContent|unsupported model/i.test(msg)
  );
}

function classifyUpstreamError(err, activeModel = GEMINI_STUDENT_MODEL, attempts = []) {
  const { rawStatus, apiStatus, msg } = parseUpstreamErrorInfo(err);

  if (rawStatus === 401 || rawStatus === 403 || /api key not valid|permission denied|unauthenticated/i.test(msg)) {
    return new GeminiUpstreamError(
      `Gemini API authentication failed (HTTP ${rawStatus || 401}): ${msg}`,
      { status: 502, code: 'GEMINI_AUTH_FAILED', upstreamStatus: rawStatus || 401, upstreamDetail: msg, attempts }
    );
  }
  if (rawStatus === 429 || apiStatus === 'RESOURCE_EXHAUSTED' || /resource exhausted|quota|rate limit|billing/i.test(msg)) {
    return new GeminiUpstreamError(
      `Gemini quota/billing limit (HTTP 429): ${msg}`,
      { status: 429, code: 'GEMINI_RATE_LIMITED', upstreamStatus: 429, upstreamDetail: msg, attempts }
    );
  }
  if (rawStatus === 503 || apiStatus === 'UNAVAILABLE' || /unavailable|high demand|overloaded/i.test(msg)) {
    return new GeminiUpstreamError(
      `Gemini service unavailable (HTTP ${rawStatus || 503}) on ${activeModel}: ${msg}`,
      { status: 502, code: 'GEMINI_TEMPORARILY_UNAVAILABLE', upstreamStatus: rawStatus || 503, upstreamDetail: msg, attempts }
    );
  }
  if (rawStatus === 404 || /not found|unsupported model/i.test(msg)) {
    return new GeminiUpstreamError(
      `Gemini model "${activeModel}" is unavailable (HTTP 404): ${msg}`,
      { status: 502, code: 'GEMINI_MODEL_UNAVAILABLE', upstreamStatus: 404, upstreamDetail: msg, attempts }
    );
  }
  if (rawStatus === 400) {
    return new GeminiUpstreamError(
      `Gemini rejected the request (HTTP 400): ${msg}`,
      { status: 502, code: 'GEMINI_BAD_REQUEST', upstreamStatus: 400, upstreamDetail: msg, attempts }
    );
  }
  return new GeminiUpstreamError(
    `Gemini request failed${rawStatus ? ` (HTTP ${rawStatus})` : ''}: ${msg.slice(0, 260)}`,
    { status: 502, code: 'GEMINI_UPSTREAM_ERROR', upstreamStatus: rawStatus, upstreamDetail: msg, attempts }
  );
}

let cachedModelDiscovery = { expiresAt: 0, models: null, error: null };

export function resetModelDiscoveryCache() {
  cachedModelDiscovery = { expiresAt: 0, models: null, error: null };
}

/**
 * Query Google Gemini API models.list() to verify which models are actually
 * available to the currently configured API key and project. Never invents IDs.
 */
export async function listAvailableGeminiModels({ clientFactory = null, forceRefresh = false } = {}) {
  const now = Date.now();
  if (!clientFactory && !forceRefresh && cachedModelDiscovery.models && now < cachedModelDiscovery.expiresAt) {
    return { models: cachedModelDiscovery.models, error: cachedModelDiscovery.error, cached: true };
  }

  const ai = createGeminiClient({ clientFactory });

  const discovered = [];
  try {
    if (typeof ai?.models?.list !== 'function') {
      return { models: [], error: 'SDK models.list is unavailable', cached: false };
    }
    const pager = await ai.models.list();
    if (pager && typeof pager[Symbol.asyncIterator] === 'function') {
      for await (const m of pager) {
        const shortId = String(m?.name || '').replace(/^models\//, '').trim();
        const actions = Array.isArray(m?.supportedActions)
          ? m.supportedActions
          : Array.isArray(m?.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
        const supportsGenerate = actions.length === 0 || actions.includes('generateContent');
        if (shortId && supportsGenerate) {
          discovered.push(shortId);
        }
        if (discovered.length >= 100) break;
      }
    } else if (Array.isArray(pager?.models)) {
      for (const m of pager.models) {
        const shortId = String(m?.name || '').replace(/^models\//, '').trim();
        if (shortId) discovered.push(shortId);
      }
    }
    if (!clientFactory) {
      cachedModelDiscovery = { expiresAt: now + 5 * 60_000, models: discovered, error: null };
    }
    return { models: discovered, error: null, cached: false };
  } catch (err) {
    const info = parseUpstreamErrorInfo(err);
    console.warn('[Gemini Models Discovery] models.list() failed:', info.rawStatus, info.msg);
    if (!clientFactory) {
      cachedModelDiscovery = { expiresAt: now + 60_000, models: [], error: `${info.rawStatus || 'ERR'}: ${info.msg}` };
    }
    return { models: [], error: `${info.rawStatus || 'ERR'}: ${info.msg}`, cached: false };
  }
}

function pickAvailableAlternativeModels(availableModels, excludeModel) {
  const availableSet = new Set(availableModels);
  const eligible = (id) =>
    id !== excludeModel &&
    !PROHIBITED_MODELS.has(id) &&
    !PAID_ONLY_MODELS.has(id) &&
    !/image|tts|transcribe|live|lyria|embedding|decision|genie|omni|veo|robotics|computer-use/i.test(id);

  const chosen = [];
  for (const preferred of PREFERRED_FREE_TEXT_CANDIDATES) {
    if (availableSet.has(preferred) && eligible(preferred)) {
      chosen.push(preferred);
    }
  }
  // If none of the known preferred list matched, pick another safe listed gemini text model from the key's list.
  if (chosen.length === 0) {
    for (const id of availableModels) {
      if (eligible(id) && /^gemini-/i.test(id) && !chosen.includes(id)) {
        chosen.push(id);
        if (chosen.length >= 2) break;
      }
    }
  }
  return chosen;
}

/**
 * Call Gemini with structured JSON output schema:
 * - Primary model (`gemini-4-hydrogen`) runs with up to 2 retries on HTTP 503 using exponential backoff.
 * - HTTP 429 quota/billing errors are never masked as 503 and report the actual upstream message.
 * - If primary fails with 404 or exhausts 503 retries, queries ai.models.list() for verified available
 *   models on this key before trying an alternative (never invents model IDs).
 * - Always throws GeminiConfigError if GEMINI_API_KEY is missing.
 */
export async function generateStructuredJson({
  systemInstruction,
  contents,
  responseSchema,
  model = GEMINI_STUDENT_MODEL,
  clientFactory = null,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxRetries = 2,
} = {}) {
  const ai = createGeminiClient({ clientFactory });

  const retryLimit = Math.max(0, Math.min(2, Number(maxRetries) || 0));
  const attemptLog = [];

  const runModelWithRetries = async (targetModel, retriesAllowed) => {
    let modelErr = null;
    for (let attempt = 0; attempt <= retriesAllowed; attempt++) {
      try {
        const res = await ai.models.generateContent({
          model: targetModel,
          contents,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema,
          },
        });
        return { res, err: null };
      } catch (err) {
        modelErr = err;
        const info = parseUpstreamErrorInfo(err);
        attemptLog.push({
          model: targetModel,
          attempt: attempt + 1,
          status: info.rawStatus,
          apiStatus: info.apiStatus,
          message: info.msg.slice(0, 180),
        });
        console.error(
          `[Gemini API Error] model=${targetModel} attempt=${attempt + 1}/${retriesAllowed + 1} status=${info.rawStatus ?? 'unknown'} apiStatus=${info.apiStatus ?? 'none'} message=${info.msg}`
        );
        // Only 503/unavailable errors get exponential backoff retries (max 2 retries).
        // Never retry or disguise 429 quota/billing, 401/403 auth, or 400 payload errors as 503.
        if (isRetryable503Error(err) && attempt < retriesAllowed) {
          const delayMs = 700 * Math.pow(2, attempt);
          await sleepFn(delayMs);
          continue;
        }
        return { res: null, err: modelErr };
      }
    }
    return { res: null, err: modelErr };
  };

  let response = null;
  let usedModel = model;
  let fallbackFrom = null;

  const primaryResult = await runModelWithRetries(model, retryLimit);
  if (primaryResult.res) {
    response = primaryResult.res;
  } else {
    const primaryErr = primaryResult.err;
    // Only inspect models.list() for an actually-available alternative when the primary model
    // is unavailable (404/NOT_FOUND) or stayed 503/UNAVAILABLE after retries. Never mask 429/401/400.
    if (!isRetryable503Error(primaryErr) && !isModelUnavailableError(primaryErr)) {
      throw classifyUpstreamError(primaryErr, model, attemptLog);
    }

    const discovery = await listAvailableGeminiModels({ clientFactory });
    const alternatives = pickAvailableAlternativeModels(discovery.models, model);
    if (alternatives.length === 0) {
      throw classifyUpstreamError(primaryErr, model, attemptLog);
    }

    let lastErr = primaryErr;
    let lastModel = model;
    for (const altModel of alternatives) {
      lastModel = altModel;
      const altResult = await runModelWithRetries(altModel, 1);
      if (altResult.res) {
        response = altResult.res;
        usedModel = altModel;
        fallbackFrom = model;
        lastErr = null;
        break;
      }
      lastErr = altResult.err;
      if (!isRetryable503Error(altResult.err) && !isModelUnavailableError(altResult.err)) {
        throw classifyUpstreamError(altResult.err, altModel, attemptLog);
      }
    }

    if (!response) {
      throw classifyUpstreamError(lastErr || primaryErr, lastModel, attemptLog);
    }
  }

  const rawText = typeof response?.text === 'string' ? response.text.trim() : '';
  if (!rawText) {
    throw new GeminiUpstreamError('Gemini returned an empty response.', {
      status: 502,
      code: 'GEMINI_EMPTY_RESPONSE',
    });
  }

  const cleanJson = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parseJsonPayload = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      const firstBrace = text.indexOf('{');
      const lastBrace = text.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        return JSON.parse(text.slice(firstBrace, lastBrace + 1));
      }
      throw new Error('No JSON object found');
    }
  };

  try {
    let parsed = parseJsonPayload(cleanJson);
    if (typeof parsed === 'string') {
      parsed = parseJsonPayload(parsed);
    }
    if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === 'object') {
      parsed = parsed[0];
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Parsed payload is not a JSON object');
    }
    return {
      data: parsed,
      model: usedModel,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      usageMetadata: response?.usageMetadata || null,
    };
  } catch {
    throw new GeminiUpstreamError('Gemini returned malformed structured JSON.', {
      status: 502,
      code: 'GEMINI_INVALID_JSON',
    });
  }
}

export { Type as GeminiType };
