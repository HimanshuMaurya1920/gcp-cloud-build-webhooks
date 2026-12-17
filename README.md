# Google Cloud Build Webhook Notifications (Success & Failure) — Pub/Sub (No Cloud Run), Monitoring Alerts & HTTP Notifier

A complete, production-tested **Node.js (Express)** + **React (Vite)** webhook receiver and step-by-step GCP guide covering **all 3 ways to receive Google Cloud Build build & deploy notifications (`SUCCESS` and `FAILURE`)** to your own webhook, Slack, Discord, Microsoft Teams, Zapier, or n8n:

1. **Pub/Sub Push + Payload Unwrapping + JavaScript UDF Transform *(Recommended — Zero Cloud Run / Zero GCS / Zero Extra IAM)*** → `POST /webhooks/pubsub`
2. **Cloud Monitoring Log-Based Alert Webhook** → `POST /webhooks/alert`
3. **Cloud Run HTTP Notifier (`cloud-build-notifiers/http`) + GCS + IAM** → `POST /webhooks/http-notifier`

> **Why this repo exists:** Almost every tutorial and official GCP doc points you straight to **Way 3** (`gcb-release/cloud-build-notifiers/http`), which forces you to provision a **Cloud Run service, a GCS bucket, 2 Service Accounts, and 3 IAM role bindings** just to send a webhook.
>
> Using **Way 1 — Pub/Sub Payload Unwrapping (`no-wrapper`) + a Pub/Sub JavaScript UDF Transform**, GCP delivers **clean, custom raw JSON** (`Content-Type: application/json`, zero Base64) directly to **custom webhooks, Slack, Discord, Teams, Zapier, or n8n** in ~1–4 seconds with **zero Cloud Run services, zero GCS buckets, and zero custom IAM roles** — while this repo **also** documents the complete Console UI + `gcloud` CLI + IAM setup for **Way 3** and **Way 2** when you actually need them.

![Google Cloud Build Webhook Receiver Dashboard showing Pub/Sub Push Unwrapped, Cloud Monitoring Alert, and HTTP Notifier](./docs/dashboard-preview.png)

---

## Comparison: Which GCP Cloud Build Notification Method Should You Use?

| Approach | Endpoint | Extra GCP Infra Needed | Latency | Custom Raw JSON? | Best Use Case |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Pub/Sub Push + Unwrapping + UDF *(Recommended)*** | `/webhooks/pubsub` | **None** (`cloud-builds` topic + subscription only) | ~1–4 sec | **Yes** (any JSON shape via JS UDF, zero Base64) | Custom webhooks, Slack/Discord/Teams URL webhooks, zero-infra CI/CD alerts |
| **2. Cloud Monitoring Alert Webhook** | `/webhooks/alert` | Log-based metrics + Alert Policy | ~1–2 min | No (fixed Incident `v1.2` JSON, UUID trigger ID only) | SRE incident lifecycle (`open`/`closed`), rate alerts (`>3 failures in 10m`), PagerDuty |
| **3. Cloud Run HTTP Notifier (`cloud-build-notifiers/http`)** | `/webhooks/http-notifier` | Cloud Run service + GCS bucket + 2 Service Accounts + IAM | ~2–5 sec | Yes (Go template + CEL filter) | External APIs needing Secret Manager auth headers/HMAC signing, or GitOps YAML templates |

Full click-by-click **GCP Console UI** steps, **`gcloud` CLI** commands, **IAM permissions**, and **real observed GCP JSON payloads** for all 3 approaches are in **[GCP-SETUP.md](./GCP-SETUP.md)**.

---

## Quick Copy-Paste Solution: Cloud Build Webhooks Without Cloud Run (Way 1)

If you just want **Google Cloud Build `SUCCESS` / `FAILURE` webhooks without deploying `cloud-build-notifiers/http` on Cloud Run**:

1. Create the **`cloud-builds`** Pub/Sub topic (`gcloud pubsub topics create cloud-builds`).
2. Create a **Push subscription** with **Enable payload unwrapping** (`--push-no-wrapper-write-metadata`) and an optional filter so `QUEUED`/`WORKING` events are skipped:
   ```text
   attributes.status = "SUCCESS" OR attributes.status = "FAILURE" OR attributes.status = "TIMEOUT" OR attributes.status = "INTERNAL_ERROR"
   ```
3. Attach a **Single Message Transform → JavaScript UDF** (`formatCloudBuild`) directly in the Pub/Sub subscription to reshape the Base64-free JSON into whatever schema your endpoint expects:

```javascript
function formatCloudBuild(message, metadata) {
  const build = JSON.parse(message.data);
  const terminal = ['SUCCESS', 'FAILURE', 'TIMEOUT', 'INTERNAL_ERROR', 'CANCELLED'];
  if (!terminal.includes(build.status)) {
    return null;
  }

  const subs = build.substitutions || {};
  if (!message.attributes) message.attributes = {};
  message.attributes['Content-Type'] = 'application/json';

  // Option A: Clean custom JSON for your own webhook / API / n8n / Zapier
  message.data = JSON.stringify({
    cloud: 'GCP',
    projectId: build.projectId,
    buildId: build.id,
    status: build.status,
    triggerName: subs.TRIGGER_NAME || null,
    branch: subs.BRANCH_NAME || null,
    commitSha: subs.SHORT_SHA || null,
    logUrl: build.logUrl,
    startTime: build.startTime || null,
    finishTime: build.finishTime || null
  });

  // Option B (Slack): replace message.data above with:
  // message.data = JSON.stringify({
  //   text: `Cloud Build *${build.status}* — \`${subs.TRIGGER_NAME || build.id}\` (${subs.BRANCH_NAME || 'manual'}) <${build.logUrl}|View Logs>`
  // });

  return message;
}
```

See **[GCP-SETUP.md](./GCP-SETUP.md)** for full click-by-click Console screenshots/steps, `gcloud` CLI commands, and real observed payloads for **Way 1, Way 2, and Way 3**.

---

## What You Get in This Demo App

- **Single-port Node + React server (`4500`):** Exposes all 3 webhook endpoints and serves the live React dashboard on one port, so a single `ngrok http 4500` tunnel works for testing.
- **Live SSE stream (`/api/events/stream`):** Real-time updates without refreshing as Cloud Build events arrive.
- **Handles both Pub/Sub modes:** Automatically parses **unwrapped (`no-wrapper`)** JSON payloads *and* legacy **Base64-encoded (`message.data`)** Pub/Sub envelopes.
- **Payload & Header Inspector:** Inspect **Decoded Payload**, **Parsed Summary**, **Raw Body**, and **HTTP Headers** (including `x-goog-pubsub-*` metadata headers) side-by-side.
- **Built-in Simulator:** Test `SUCCESS` and `FAILURE` payloads for all 3 channels directly from the UI before wiring GCP.

---

## 1. Install & Build

```bash
git clone https://github.com/himanshumaurya1920/gcp-cloud-build-webhooks.git
cd gcp-cloud-build-webhooks
npm run install:all
npm run build
```

## 2. Start the Webhook Server

```bash
npm start
```

Server runs on `http://localhost:4500`:
- Live UI Dashboard: `http://localhost:4500`
- Health Check: `GET http://localhost:4500/healthz`
- Endpoint 1 (Pub/Sub Push — Recommended): `POST http://localhost:4500/webhooks/pubsub`
- Endpoint 2 (Cloud Monitoring Alert): `POST http://localhost:4500/webhooks/alert`
- Endpoint 3 (Cloud Run HTTP Notifier): `POST http://localhost:4500/webhooks/http-notifier`

*(For frontend hot-reload during UI development, run `npm run dev:server` and `npm run dev:client` in two terminals; Vite proxies `/webhooks` and `/api` to port `4500`.)*

---

## 3. Expose Locally via `ngrok`

In a separate terminal:

```bash
ngrok http 4500
```

Copy the HTTPS forwarding URL printed by ngrok (for example, `https://your-subdomain.ngrok-free.dev`), paste it into **Public Base URL** at the top of `http://localhost:4500`, and copy each endpoint URL directly from the dashboard.

---

## 4. Quick Local Tests (`curl` or Automated Suite)

Run the included end-to-end test suite (tests all 3 endpoints + unwrapped Pub/Sub + live SSE):

```bash
npm test
```

Or test manually with `curl`:

```bash
# 1. Simulate Way 1 (Pub/Sub Unwrapped + Transformed JSON)
curl -X POST http://localhost:4500/webhooks/pubsub \
  -H "Content-Type: application/json" \
  -d '{
    "cloud": "GCP",
    "projectId": "your-gcp-project-id",
    "buildId": "5593ac6b-bb99-4171-bdfb-ded6a5022d8f",
    "status": "SUCCESS",
    "triggerName": "deploy-backend",
    "branch": "main",
    "commitSha": "690ba17",
    "logUrl": "https://console.cloud.google.com/cloud-build/builds;region=asia-south1/5593ac6b-bb99-4171-bdfb-ded6a5022d8f"
  }'

# 2. Simulate Way 2 (Cloud Monitoring Alert)
curl -X POST http://localhost:4500/webhooks/alert \
  -H "Content-Type: application/json" \
  -d '{
    "version": "1.2",
    "incident": {
      "incident_id": "test-123",
      "scoping_project_id": "your-gcp-project-id",
      "state": "open",
      "severity": "Error",
      "policy_name": "Cloud Build Failure Alert",
      "condition_name": "Cloud Build status == FAILURE",
      "summary": "Build failed for deploy-backend in asia-south1"
    }
  }'

# 3. Simulate Way 3 (Cloud Run HTTP Notifier)
curl -X POST http://localhost:4500/webhooks/http-notifier \
  -H "Content-Type: application/json" \
  -d '{
    "source": "cloud-build-notifiers/http",
    "projectId": "your-gcp-project-id",
    "buildId": "demo-build-001",
    "status": "SUCCESS",
    "triggerName": "deploy-backend",
    "branch": "main",
    "commitSha": "a1b2c3d"
  }'
```

---

## 5. Step-by-Step GCP Setup (Console UI & `gcloud` CLI)

Follow **[GCP-SETUP.md](./GCP-SETUP.md)** for complete instructions covering:
- **Way 1:** `cloud-builds` Pub/Sub topic + Push subscription (`Enable payload unwrapping` + `Write metadata` + JavaScript UDF Transform)
- **Way 2:** Cloud Logging counter metrics + Cloud Monitoring Alert Policies + Webhook Notification Channel
- **Way 3:** Full `cloud-build-notifiers/http` deployment on Cloud Run (`sa-http-notifier`, `sa-pubsub-notifier-invoker`, GCS bucket permissions, `roles/iam.serviceAccountTokenCreator`, `roles/run.invoker`)
- Safe `deploy-backend` failure testing without modifying `main`, plus real captured GCP payloads for all 3 methods.

---

## Frequently Asked Questions (FAQ)

### How do I receive Google Cloud Build notifications without Cloud Run (`cloud-build-notifiers`)?
Use **Way 1** in this guide: create the `cloud-builds` Pub/Sub topic and attach a **Push subscription with Payload Unwrapping (`no-wrapper`) and a JavaScript UDF transform**. Pub/Sub decodes and formats the Cloud Build JSON natively and POSTs raw `application/json` to any HTTPS webhook URL—no Cloud Run container, GCS bucket, or custom service accounts required.

### How do I decode the Base64 `message.data` from `cloud-builds` without writing a webhook parser?
Enable **Payload Unwrapping** (`--push-no-wrapper-write-metadata` in `gcloud`, or check **Enable payload unwrapping** + **Write metadata** in GCP Console) on your Pub/Sub Push subscription. Pub/Sub strips the `{ "message": { "data": "<base64>" } }` envelope automatically and moves Pub/Sub metadata into `x-goog-pubsub-*` HTTP headers.

### How do I send Cloud Build failure/success notifications to Slack, Discord, or Microsoft Teams?
Point a **Way 1** Pub/Sub Push subscription directly at your Slack/Discord/Teams incoming webhook URL and return `{"text": "..."}` (Slack) or `{"content": "..."}` (Discord) from the JavaScript UDF. You do **not** need domain verification for Pub/Sub Push endpoints, and you avoid deploying `cloud-build-notifiers/slack`.

### When should I still use Way 3 (`cloud-build-notifiers/http` + Cloud Run + IAM)?
Use **Way 3** (fully documented in [GCP-SETUP.md](./GCP-SETUP.md#way-3-cloud-build--pubsub--cloud-run-http-notifier--webhookshttp-notifier)) when your target webhook requires **static secret headers or HMAC signatures** stored in **Secret Manager** (never hardcode secrets in a Pub/Sub UDF), when you need outbound API enrichment (e.g., querying GitHub PRs or Jira), or when you want GitOps YAML + Go templates in GCS.

### When should I use Way 2 (Cloud Monitoring Log-Based Alert Webhook)?
Use **Way 2** when you want SRE incident workflows (`open`/`closed` state, acknowledgments, escalation policies, PagerDuty/Opsgenie) or rate/threshold rules such as *"alert only if more than 3 builds fail in 10 minutes"*.

---

## License

[MIT](./LICENSE)
