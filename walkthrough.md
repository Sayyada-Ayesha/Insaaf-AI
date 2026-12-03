# Security Summary

During the repository audit and Google Cloud deployment-readiness review for INSAaf AI, the following protections were audited and hardened:

1. **Safe HTML Print Preview Escaping (`src/components/DocumentIntelligenceSection.tsx`)**:
   - The three document print-preview helpers (`printResult`, `printCompareResult`, and `printChecklistResult`) previously escaped only `<` characters before writing generated text into a print window.
   - Replaced partial escaping with a dedicated `escapeHtml` helper escaping `&`, `<`, `>`, `"`, and `'` consistently, added `noopener,noreferrer` window flags, and surfaced an explicit UI alert when browser popups are blocked.

2. **Truthful Directory & Verification Labeling (`src/components/LegalAidSection.tsx`)**:
   - Fallback sample advocate records (`SEED_LAWYERS`) were previously bannered as `Verified Local Directory` and missing `verifiedStatus` values defaulted to `Verified Public Record`.
   - Updated the fallback banner to `Sample Public Reference Directory` and restricted the green `Verified` badge strictly to live Firestore records explicitly marked `Verified`, labeling unverified or seed entries clearly.

3. **Zero-Key Cloud Authentication & Project Isolation (`server/geminiClient.js`, `server/adminSdk.js`, `server/authz.js`)**:
   - Added Application Default Credentials support for Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`, `VERTEX_AI_PROJECT=gdp-event-tkg7o2`, `VERTEX_AI_LOCATION=global`) and Firebase Admin (`FIREBASE_USE_ADC=1`) so Cloud Run deployments avoid static private-key JSON exports.
   - Ensured Firebase Admin project resolution strictly uses `FIREBASE_PROJECT_ID`, `VITE_FIREBASE_PROJECT_ID`, or `firebase-applet-config.json` (`synx-ai-project`), never `GOOGLE_CLOUD_PROJECT`, and keeps deny-by-default (`503`) enforcement intact when credentials are unconfigured.

4. **Strict CORS Allowlist & Graceful Shutdown (`server/index.js`)**:
   - Added `ALLOWED_ORIGINS` comma-separated exact origin matching alongside `APP_URL`, `localhost`, `127.0.0.1`, and `*.run.app`, and added `SIGTERM`/`SIGINT` HTTP server draining for Cloud Run container lifecycles.

## PoC Verification

- **Escaping check**: Confirmed `escapeHtml('<script>"test"&\'x\'</script>')` outputs `&lt;script&gt;&quot;test&quot;&amp;&#39;x&#39;&lt;/script&gt;` with no raw HTML or attribute delimiters in generated print markup.
- **Unverified lawyer badge check**: Confirmed fallback seed data renders amber `Sample Public Reference Directory` and `Public Reference` badges rather than `Verified`.
- **Auth deny-by-default & Vertex ADC mode check**: Verified in `tests/unit/testStudentAgent.mjs` and `tests/unit/testCivicAuthz.cjs` that missing credentials still fail closed (`503`), while `GOOGLE_GENAI_USE_VERTEXAI=true` reports `authMode: "vertex-adc"`.
