/**
 * server/adminSdk.js — Firebase Admin SDK bootstrap from the environment.
 *
 * A service account is read from one of three places, and its value is never
 * logged, echoed into an error, or written to disk:
 *   FIREBASE_SERVICE_ACCOUNT_JSON  the JSON itself
 *   FIREBASE_SERVICE_ACCOUNT_B64   the JSON, base64 wrapped for a single-line env var
 *   GOOGLE_APPLICATION_CREDENTIALS path to the JSON file
 *
 * `firebase-admin` is imported lazily by authz.js, so a machine with no
 * credential never loads this file at all.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The client SDK is bound to a named database (`firestoreDatabaseId` in
 * firebase-applet-config.json), not to `(default)`. The Admin SDK must target the
 * same database or the server writes where the app never reads. `getFirestore(app,
 * projectId)` would silently open a database *named after the project* instead.
 */
export const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-remixinsaafai-083714b3-5a31-4cec-8b91-019837a5c6e8';

export function firestoreDatabaseId(env = process.env) {
  return env.FIRESTORE_DATABASE_ID || env.FIREBASE_FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID;
}

export function readFirebaseAppletProjectId() {
  try {
    const cfgPath = path.join(__dirname, '..', 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && typeof cfg.projectId === 'string' && cfg.projectId.trim()) {
        return cfg.projectId.trim();
      }
    }
  } catch {
    // ignore missing or malformed optional config file
  }
  return '';
}

export function isFirebaseAdcEnabled(env = process.env) {
  const raw = String(env.FIREBASE_USE_ADC || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function readCredential(env) {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return { value: env.FIREBASE_SERVICE_ACCOUNT_JSON, from: 'FIREBASE_SERVICE_ACCOUNT_JSON' };
  }
  if (env.FIREBASE_SERVICE_ACCOUNT_B64) {
    const value = Buffer.from(env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
    return { value, from: 'FIREBASE_SERVICE_ACCOUNT_B64' };
  }
  if (env.GOOGLE_APPLICATION_CREDENTIALS) {
    const credPath = env.GOOGLE_APPLICATION_CREDENTIALS;
    if (!fs.existsSync(credPath)) {
      // Only the variable name is reported — never the file's contents.
      throw Object.assign(new Error(`Credential file configured by GOOGLE_APPLICATION_CREDENTIALS was not found.`), { code: 'credential_missing_file' });
    }
    return { value: fs.readFileSync(credPath, 'utf8'), from: 'GOOGLE_APPLICATION_CREDENTIALS' };
  }
  return null;
}

/**
 * @returns {Promise<null | { auth(): object, firestore(): object }>} null when
 * no credential is present, so callers can stay in deny-by-default mode.
 */
export async function initAdminSdk(env = process.env) {
  const credential = readCredential(env);

  if (!credential) {
    if (!isFirebaseAdcEnabled(env)) return null;
    // Never fall back to GOOGLE_CLOUD_PROJECT: Cloud Run runs in gdp-event-tkg7o2 while
    // Firebase Auth & Firestore stay in synx-ai-project (firebase-applet-config.json).
    const projectId = env.FIREBASE_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID || readFirebaseAppletProjectId() || '';
    if (!projectId) {
      throw Object.assign(new Error('No Firebase project id for ADC. Set FIREBASE_PROJECT_ID (for example synx-ai-project).'), { code: 'project_id_missing' });
    }
    const { initializeApp, getApps, applicationDefault } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const { getFirestore } = await import('firebase-admin/firestore');
    const app = getApps().length ? getApps()[0] : initializeApp({
      credential: applicationDefault(),
      projectId,
      databaseURL: env.FIREBASE_DATABASE_URL || env.VITE_FIREBASE_DATABASE_URL || undefined
    });
    return { app, auth: () => getAuth(app), firestore: () => getFirestore(app, firestoreDatabaseId(env)) };
  }

  let parsed;
  try {
    parsed = JSON.parse(credential.value);
  } catch {
    throw Object.assign(new Error(`${credential.from} is not valid JSON.`), { code: 'credential_not_json' });
  }

  const projectId = env.FIREBASE_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID || parsed.project_id || readFirebaseAppletProjectId() || '';
  if (!projectId) {
    throw Object.assign(new Error('No project id for the Admin SDK. Set FIREBASE_PROJECT_ID or include project_id in the service account.'), { code: 'project_id_missing' });
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw Object.assign(new Error('The service account is missing client_email or private_key. A web-app API key cannot be used here.'), { code: 'credential_incomplete' });
  }

  const { initializeApp, getApps, cert } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');
  const { getFirestore } = await import('firebase-admin/firestore');

  const app = getApps().length ? getApps()[0] : initializeApp({
    credential: cert({
      projectId,
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key.replace(/\\n/g, '\n')
    }),
    projectId,
    databaseURL: env.FIREBASE_DATABASE_URL || env.VITE_FIREBASE_DATABASE_URL || undefined
  });

  return { app, auth: () => getAuth(app), firestore: () => getFirestore(app, firestoreDatabaseId(env)) };
}
