# INSAaf AI — Google Cloud Run & Vertex AI Deployment Guide

This guide deploys **INSAaf AI** to **Google Cloud Run** in GCP project `gdp-event-tkg7o2` using **Vertex AI** (already enabled in `gdp-event-tkg7o2`), while keeping **Firebase Authentication** and **Cloud Firestore** on the existing Firebase project **`synx-ai-project`** (`ai-studio-remixinsaafai-083714b3-5a31-4cec-8b91-019837a5c6e8`) and keeping your existing Vercel deployment untouched until Cloud Run is verified.

---

## Architecture Summary

| Component | GCP / Firebase Project | Authentication Mechanism | Notes |
|---|---|---|---|
| **Cloud Run Service (`insaaf-ai`)** | `gdp-event-tkg7o2` | Dedicated Cloud Run Runtime Service Account | Serves `dist/` SPA + `/api/*` on port `8080` |
| **Student Rights AI Agent (`gemini-4-hydrogen`)** | `gdp-event-tkg7o2` | Application Default Credentials (`GOOGLE_GENAI_USE_VERTEXAI=true`) | No static `GEMINI_API_KEY` needed on Cloud Run |
| **Firebase Auth & Admin Verification** | `synx-ai-project` | Cross-project ADC (`FIREBASE_USE_ADC=1`) | Reads `FIREBASE_PROJECT_ID=synx-ai-project` (never `GOOGLE_CLOUD_PROJECT`) |
| **Cloud Firestore (Named DB)** | `synx-ai-project` | Cross-project ADC (`FIRESTORE_DATABASE_ID`) | Named database: `ai-studio-remixinsaafai-083714b3-5a31-4cec-8b91-019837a5c6e8` |

---

## Step 1 — Authenticate & Enable Required APIs in `gdp-event-tkg7o2`

```bash
gcloud auth login
gcloud config set project gdp-event-tkg7o2

gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  aiplatform.googleapis.com \
  --project=gdp-event-tkg7o2
```

---

## Step 2 — Create an Artifact Registry Repository

```bash
gcloud artifacts repositories create insaaf-ai \
  --repository-format=docker \
  --location=us-central1 \
  --description="INSAaf AI Cloud Run images" \
  --project=gdp-event-tkg7o2
```

---

## Step 3 — Create a Dedicated Cloud Run Service Account & Grant Least-Privilege IAM

```bash
gcloud iam service-accounts create insaaf-ai-runner \
  --display-name="INSAaf AI Cloud Run Runtime" \
  --project=gdp-event-tkg7o2
```

1. **Grant Vertex AI access in `gdp-event-tkg7o2`:**
```bash
gcloud projects add-iam-policy-binding gdp-event-tkg7o2 \
  --member="serviceAccount:insaaf-ai-runner@gdp-event-tkg7o2.iam.gserviceaccount.com" \
  --role="roles/aiplatform.user"
```

2. **Grant cross-project Firebase Auth & Firestore access in `synx-ai-project`** (requires Owner / IAM Admin on `synx-ai-project`, no JSON key exports needed):
```bash
gcloud projects add-iam-policy-binding synx-ai-project \
  --member="serviceAccount:insaaf-ai-runner@gdp-event-tkg7o2.iam.gserviceaccount.com" \
  --role="roles/firebaseauth.admin"

gcloud projects add-iam-policy-binding synx-ai-project \
  --member="serviceAccount:insaaf-ai-runner@gdp-event-tkg7o2.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

> **Alternative if cross-project IAM is restricted by org policy:** store a `synx-ai-project` Firebase service account JSON in Google Cloud Secret Manager (`insaaf-firebase-sa`) in `gdp-event-tkg7o2`, mount it as `FIREBASE_SERVICE_ACCOUNT_JSON`, and omit `FIREBASE_USE_ADC=1`.

---

## Step 4 — Build & Deploy to Cloud Run

Using Cloud Build (`cloudbuild.yaml`) or direct `gcloud run deploy`:

```bash
gcloud builds submit \
  --project=gdp-event-tkg7o2 \
  --region=us-central1 \
  --tag=us-central1-docker.pkg.dev/gdp-event-tkg7o2/insaaf-ai/insaaf-ai:latest .

gcloud run deploy insaaf-ai \
  --project=gdp-event-tkg7o2 \
  --region=us-central1 \
  --image=us-central1-docker.pkg.dev/gdp-event-tkg7o2/insaaf-ai/insaaf-ai:latest \
  --service-account=insaaf-ai-runner@gdp-event-tkg7o2.iam.gserviceaccount.com \
  --platform=managed \
  --allow-unauthenticated \
  --port=8080 \
  --memory=1Gi \
  --cpu=1 \
  --min-instances=0 \
  --max-instances=5 \
  --timeout=120 \
  --set-env-vars="NODE_ENV=production,TRUST_PROXY=1,GOOGLE_GENAI_USE_VERTEXAI=true,VERTEX_AI_PROJECT=gdp-event-tkg7o2,VERTEX_AI_LOCATION=global,VERTEX_AI_MODEL=gemini-4-hydrogen,FIREBASE_USE_ADC=1,FIREBASE_PROJECT_ID=synx-ai-project,FIRESTORE_DATABASE_ID=ai-studio-remixinsaafai-083714b3-5a31-4cec-8b91-019837a5c6e8"
```

After the first deploy returns the `https://insaaf-ai-xxxx.run.app` URL, set `APP_URL` and any custom domain in `ALLOWED_ORIGINS`:

```bash
SERVICE_URL=$(gcloud run services describe insaaf-ai --project=gdp-event-tkg7o2 --region=us-central1 --format='value(status.url)')
gcloud run services update insaaf-ai \
  --project=gdp-event-tkg7o2 \
  --region=us-central1 \
  --update-env-vars="APP_URL=${SERVICE_URL}"
```

---

## Step 5 — Authorize Cloud Run Host in Firebase Authentication (`synx-ai-project`)

In **Firebase Console -> `synx-ai-project` -> Authentication -> Settings -> Authorized domains**:
- Add your Cloud Run domain (`insaaf-ai-xxxx.run.app`) so Google Sign-In works from Cloud Run.

---

## Step 6 — Post-Deployment Smoke Verification

```bash
curl -s "${SERVICE_URL}/api/health"
# Expected: status="ok", auth.configured=true, auth.credentialSource="adc", firestoreDatabaseId="ai-studio-remixinsaafai-..."

curl -s "${SERVICE_URL}/api/ai/student-agent/status"
# Expected: configured=true, authMode="vertex-adc", model="gemini-4-hydrogen"

curl -s -X POST "${SERVICE_URL}/api/ai/student-agent" \
  -H "Content-Type: application/json" \
  -d '{"message":"What is HEC policy on semester fee refund within first week?","preferredLanguage":"en"}'
```

---

## Rollback Plan

1. **Cloud Run Revision Rollback:**
   ```bash
   gcloud run revisions list --service=insaaf-ai --project=gdp-event-tkg7o2 --region=us-central1
   gcloud run services update-traffic insaaf-ai --project=gdp-event-tkg7o2 --region=us-central1 --to-revisions=<PREVIOUS_REVISION>=100
   ```
2. **Vercel Production Remains Live:** Because Vercel (`vercel.json`, `/api/[...all].js`, `/api/index.js`) is untouched, your existing Vercel URL remains available as an immediate fallback until Cloud Run traffic verification is complete.
