# GCP Setup Guide: 3 Ways to Receive Cloud Build Success & Failure Notifications

This guide walks through configuring all **3 notification mechanisms** in GCP (using `asia-south1` / Mumbai as the example region) and routing them to your local `gcp-cloud-build-webhooks` receiver via `ngrok`.

Every step includes **both** **GCP Console UI (visual click-by-click)** and **`gcloud` CLI** options.

---

## Architecture Comparison

| Way | Endpoint | Pipeline Flow | Latency | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **1. Pub/Sub Push *(Recommended)*** | `/webhooks/pubsub` | Cloud Build → `cloud-builds` Topic → Push Subscription (Unwrapped + Transform UDF) → Endpoint | Near real-time (~1–4 sec) | **Best overall:** custom raw JSON directly to any webhook with zero Cloud Run or GCS infra |
| **2. Cloud Monitoring Alert** | `/webhooks/alert` | Cloud Build Logs → Log-based Metric → Alert Policy → Webhook Channel | ~1–2 min (metric window) | SRE alerting, threshold rules, incident open/close tracking |
| **3. HTTP Notifier (Cloud Run)** | `/webhooks/http-notifier` | Cloud Build → `cloud-builds` Topic → Cloud Run (`cloud-build-notifiers/http`) → Endpoint | Near real-time (~2–5 sec) | External APIs needing Secret Manager auth headers/HMAC signing, or Go templates |

### When to Use Each Approach (Decision Guide)

**Default Best Choice — Way 1 (Pub/Sub Push + Payload Unwrapping + JavaScript UDF):**
* **Custom Webhooks (your own backend / Node / Python / Go):** Delivers clean raw `application/json` directly in ~1–4s with full build context (`triggerName`, `branch`, `commitSha`, `logUrl`), zero Cloud Run/GCS overhead, and optional GCP **OIDC authentication** (`--push-auth-service-account`).
* **External URL-Based Webhooks (Slack, Discord, Microsoft Teams, Zapier, n8n):** Works directly too — Pub/Sub Push does not require domain verification, and your JavaScript UDF can output `{"text": "..."}` (Slack) or `{"content": "..."}` (Discord) with `Content-Type: application/json`.

**Still Use Way 2 (Cloud Monitoring Alert) When:**
* You want **SRE incident management** (`open` → `closed` lifecycle, alert acknowledgments, snoozing, escalation policies, PagerDuty / Opsgenie / SMS / Email / native Cloud Monitoring Slack channels).
* You want **threshold or rate-based alerting** (e.g., *"alert only if >3 builds fail in 10 minutes"* rather than firing on every individual build).
* Fixed Cloud Monitoring Incident `v1.2` JSON is acceptable (no custom webhook schema or trigger name/branch/commit fields needed in the payload).

**Still Use Way 3 (Cloud Run HTTP Notifier) — or a Custom Cloud Run Forwarder — When:**
* The target API requires **secret auth headers or HMAC body signing** (`Authorization: Bearer <STATIC_API_KEY>`, `X-API-Key`, etc.) fetched from **Secret Manager** — never store secret tokens inside a Pub/Sub UDF.
* You need **external API lookups or complex enrichment** before sending (for example, fetching PR/commit metadata from GitHub or updating Jira tickets — Pub/Sub UDFs are sandboxed with no outbound network calls and a 500ms limit).
* You prefer **declarative YAML + Go templates** in GCS (`http-notifier.yaml` + `http-template.json`) or Google's other official notifier targets (Slack App bot token, SMTP email, BigQuery).

---

## 0. Common Setup (Run First)

Start your local receiver and `ngrok` tunnel:

```bash
# Terminal 1 (serves both the React dashboard & all 3 webhook endpoints on port 4500)
cd gcp-cloud-build-webhooks
npm start

# Terminal 2
ngrok http 4500
```

Set shell variables if you plan to run the CLI commands (update `PROJECT_ID`, `NGROK_URL` if your tunnel restarts, and `NOTIFIER_BUCKET`):

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
export NGROK_URL="https://your-subdomain.ngrok-free.app"
export NOTIFIER_BUCKET="${PROJECT_ID}-cb-notifiers"
```

### Enable Required GCP APIs

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → APIs & Services → Library**.
2. Search for and click **Enable** on each of these 6 APIs (if not already enabled):
   * `Cloud Build API`
   * `Cloud Pub/Sub API`
   * `Cloud Run Admin API`
   * `Cloud Monitoring API`
   * `Cloud Logging API`
   * `Cloud Storage API`

#### Option B: `gcloud` CLI
```bash
gcloud services enable \
  cloudbuild.googleapis.com \
  pubsub.googleapis.com \
  run.googleapis.com \
  monitoring.googleapis.com \
  logging.googleapis.com \
  storage.googleapis.com
```

> **Important `ngrok` Note:** Free `ngrok` URLs change every time you restart `ngrok`. If your URL changes, update the Pub/Sub Push Subscription endpoint (Way 1), the Webhook Notification Channel (Way 2), and `http-notifier.yaml` + deploy a new Cloud Run revision (Way 3).

---

## Way 1: Cloud Build → Pub/Sub (`cloud-builds` + Unwrapped Transform) → `/webhooks/pubsub` *(Recommended)*

Whenever any build in your project (including regional triggers in `asia-south1`) changes status (`QUEUED`, `WORKING`, `SUCCESS`, `FAILURE`, `TIMEOUT`, `CANCELLED`), Cloud Build automatically publishes a message to the **`cloud-builds`** Pub/Sub topic if that topic exists.

### Step 1A: Create the `cloud-builds` Topic

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Pub/Sub → Topics**.
2. Check if a topic named **`cloud-builds`** already exists. If not, click **Create topic**.
3. Set **Topic ID:** `cloud-builds` *(exact name required by Cloud Build)*.
4. **Uncheck `Add a default subscription`** *(you will create your own Push subscription in Step 1B)*, keep all other checkboxes unchecked and **Encryption** on `Google-managed encryption key`, then click **Create**.

#### Option B: `gcloud` CLI
```bash
gcloud pubsub topics create cloud-builds
```

### Step 1B: Create a Push Subscription (With Payload Unwrapping + Transform)

Enabling **Payload Unwrapping** (`no-wrapper`) + a **JavaScript UDF Transform** lets Pub/Sub reshape the Cloud Build event into **any custom JSON format** and deliver it directly as raw JSON (`Content-Type: application/json`, zero Base64).

#### Option A: GCP Console UI (Visual Steps — Recommended)
1. Open **GCP Console → Pub/Sub → Subscriptions** (or click **Create subscription** inside the `cloud-builds` topic page).
2. Click **Create subscription** and set:
   * **Subscription ID:** `cloud-builds-demo-push`
   * **Select a Cloud Pub/Sub topic:** `projects/<PROJECT_ID>/topics/cloud-builds`
   * **Delivery type:** Select **`Push`**
   * **Endpoint URL:** `https://<YOUR_NGROK_DOMAIN>/webhooks/pubsub` (e.g. `${NGROK_URL}/webhooks/pubsub`)
   * Check **`Enable payload unwrapping`** and **`Write metadata`** *(strips the Base64 `message.data` envelope and puts Pub/Sub metadata into `x-goog-pubsub-*` headers)*
   * **Acknowledgement deadline:** `20` seconds
   * **Subscription filter** *(optional — keeps out `QUEUED` and `WORKING` noise)*:
     ```text
     attributes.status = "SUCCESS" OR attributes.status = "FAILURE" OR attributes.status = "TIMEOUT" OR attributes.status = "INTERNAL_ERROR"
     ```
3. Under **Transforms → + Add a transform → JavaScript UDF**, set **Function name** = `formatCloudBuild` and paste:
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

     return message;
   }
   ```
4. Click **Create**.

*(To update the URL later in Console UI when `ngrok` restarts: open **Pub/Sub → Subscriptions → `cloud-builds-demo-push` → Edit → Endpoint URL → Update**.)*

#### Option B: `gcloud` CLI
```bash
# Creates the unwrapped push subscription (attach the JavaScript UDF Transform in Console UI if reshaping payload)
gcloud pubsub subscriptions create cloud-builds-demo-push \
  --topic=cloud-builds \
  --push-endpoint="${NGROK_URL}/webhooks/pubsub" \
  --push-no-wrapper-write-metadata \
  --message-filter='attributes.status = "SUCCESS" OR attributes.status = "FAILURE" OR attributes.status = "TIMEOUT" OR attributes.status = "INTERNAL_ERROR"' \
  --ack-deadline=20
```

> **Updating later via CLI if your ngrok URL changes:**
> ```bash
> gcloud pubsub subscriptions modify-push-config cloud-builds-demo-push \
>   --push-endpoint="${NGROK_URL}/webhooks/pubsub"
> ```

When a build finishes, `/webhooks/pubsub` receives either the unwrapped transformed JSON directly (when Payload Unwrapping + Transform is enabled) or the standard Base64-encoded Pub/Sub envelope (without unwrapping), and streams it live to the React dashboard.

> **Tip — Using Way 1 Directly for Slack / Discord / Teams:**
> Because **Payload Unwrapping + Write Metadata** sends raw JSON without a Pub/Sub envelope, you can point a Push subscription directly at an external incoming webhook URL (whose secret is inside the URL) by returning its expected JSON shape in the UDF:
> ```javascript
> // Example: Slack / Discord format directly from Pub/Sub UDF
> const subs = build.substitutions || {};
> message.attributes['Content-Type'] = 'application/json';
> message.data = JSON.stringify({
>   text: `Cloud Build *${build.status}* — \`${subs.TRIGGER_NAME || build.id}\` (${subs.BRANCH_NAME || 'manual'}) <${build.logUrl}|View Logs>`
> });
> ```

---

## Way 2: Cloud Monitoring Alert → `/webhooks/alert`

Cloud Build writes build completion logs to Cloud Logging (`resource.type="build"`). You create log-based counter metrics for **Failure** and **Success**, then attach a **Webhook Notification Channel**.

### Step 2A: Create Log-Based Counter Metrics

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Logging → Logs-based Metrics**.
2. Click **Create Metric** (top bar).
3. Create **Metric 1 (Failures)**:
   * **Metric Type:** `Counter`
   * **Log-based metric name:** `cloudbuild_build_failures`
   * **Description:** `Count of failed Cloud Build executions`
   * **Build filter:**
     ```text
     resource.type="build" AND (severity="ERROR" OR textPayload=~"FAILED" OR textPayload=~"ERROR:" OR textPayload=~"step exited with non-zero status")
     ```
   * Leave **Units** as `1` (default) and click **Create Metric**.
4. Click **Create Metric** again to create **Metric 2 (Successes)**:
   * **Metric Type:** `Counter`
   * **Log-based metric name:** `cloudbuild_build_successes`
   * **Description:** `Count of successful Cloud Build executions`
   * **Build filter:**
     ```text
     resource.type="build" AND textPayload="DONE"
     ```
   * Click **Create Metric**.

#### Option B: `gcloud` CLI
```bash
# Metric 1: Failed builds (ERROR severity or failure text in Cloud Build logs)
gcloud logging metrics create cloudbuild_build_failures \
  --description="Count of failed Cloud Build executions" \
  --log-filter='resource.type="build" AND (severity="ERROR" OR textPayload=~"FAILED" OR textPayload=~"ERROR:" OR textPayload=~"step exited with non-zero status")'

# Metric 2: Successful builds (Cloud Build logs emit DONE when all steps succeed)
gcloud logging metrics create cloudbuild_build_successes \
  --description="Count of successful Cloud Build executions" \
  --log-filter='resource.type="build" AND textPayload="DONE"'
```

*(Tip: In **Cloud Logging → Logs Explorer**, run `resource.type="build"` after a test build in `asia-south1` to inspect the exact `textPayload` / `severity` fields emitted by your builds.)*

### Step 2B: Create the Webhook Notification Channel (Console UI)

1. Open **GCP Console → Monitoring → Alerting → Edit notification channels**.
2. Scroll down to **Webhooks** and click **Add New**.
3. Fill in:
   * **Endpoint URL:** `https://<YOUR_NGROK_DOMAIN>/webhooks/alert` (e.g. `${NGROK_URL}/webhooks/alert`)
   * **Display Name:** `Local Demo Alert Webhook`
4. Click **Test Connection** — you should immediately see a test event appear in the React dashboard at `http://localhost:4500`.
5. Click **Save**.

### Step 2C: Create Alert Policies (Console UI)

1. Open **GCP Console → Monitoring → Alerting → Create Policy**.
2. **Failure Policy:**
   * Click **Select a metric**.
   * *(Important if no build has failed since creating the metric:)* Toggle **Active** off (or uncheck **"Show only active resources & metrics"**) so newly created `logging/user/...` metrics appear.
   * Select **Cloud Build (`build`) → Logs-based metrics → `logging/user/cloudbuild_build_failures`** and click **Apply**.
   * Under **Transform data**, set **Rolling window** to `1 min` and **Rolling window function** to `Sum` (or `Count`). Click **Next**.
   * Under **Configure alert trigger**: set **Threshold position** = `Above threshold`, **Threshold value** = `0`, **Retest window** = `Most recent value` (or `1 min`). Click **Next**.
   * Under **Notifications and name**:
     * Click **Notification Channels**, check **`Local Demo Alert Webhook`**, and click **OK**.
     * **Alert policy name:** `Cloud Build Failure Alert`
   * Click **Next → Create Policy**.
3. **Success Policy:**
   * Repeat **Create Policy** using metric **`logging/user/cloudbuild_build_successes`**, same threshold (`> 0`), same webhook channel **`Local Demo Alert Webhook`**, and name it **`Cloud Build Success Alert`**.

*(Note: Cloud Monitoring alert policies notify when an incident opens and again when the metric drops back to 0 and the incident closes.)*

---

## Way 3: Cloud Build → Pub/Sub → Cloud Run HTTP Notifier → `/webhooks/http-notifier`

Google Cloud provides an official pre-built container image (`us-east1-docker.pkg.dev/gcb-release/cloud-build-notifiers/http:latest`) that subscribes to `cloud-builds` via a Pub/Sub push subscription, evaluates a CEL `filter`, renders a Go JSON template, and POSTs the formatted payload to your webhook URL.

### Step 3A: Create Bucket & Upload Notifier Config + Template

First, edit `gcp-cloud-build-webhooks/gcp-configs/http-notifier.yaml` locally:
* Replace `https://REPLACE_WITH_YOUR_NGROK_SUBDOMAIN.ngrok-free.app/webhooks/http-notifier` with `https://<YOUR_NGROK_DOMAIN>/webhooks/http-notifier`.
* Replace `gs://REPLACE_WITH_YOUR_BUCKET/notifiers/http-template.json` with `gs://<YOUR_BUCKET_NAME>/notifiers/http-template.json`.

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Cloud Storage → Buckets → Create**.
2. Set:
   * **Name your bucket:** `<YOUR_PROJECT_ID>-cb-notifiers` (globally unique)
   * **Location type:** `Region` → **`asia-south1 (Mumbai)`**
   * **Access control:** `Uniform`
   * Click **Create**.
3. Open the newly created bucket, click **Create folder**, name it `notifiers`, and open the `notifiers/` folder.
4. Click **Upload → Upload files**, and upload both:
   * `gcp-cloud-build-webhooks/gcp-configs/http-template.json`
   * `gcp-cloud-build-webhooks/gcp-configs/http-notifier.yaml`

#### Option B: `gcloud` CLI
```bash
gcloud storage buckets create gs://${NOTIFIER_BUCKET} \
  --location=${REGION} \
  --uniform-bucket-level-access

gcloud storage cp gcp-cloud-build-webhooks/gcp-configs/http-template.json \
  gs://${NOTIFIER_BUCKET}/notifiers/http-template.json

gcloud storage cp gcp-cloud-build-webhooks/gcp-configs/http-notifier.yaml \
  gs://${NOTIFIER_BUCKET}/notifiers/http-notifier.yaml
```

### Step 3B: Create Dedicated Service Accounts & IAM Permissions

#### Option A: GCP Console UI (Visual Steps)
1. **Create Runtime SA (`sa-http-notifier`):**
   * Open **GCP Console → IAM & Admin → Service Accounts → Create service account**.
   * **Service account name:** `sa-http-notifier` → **Create and continue** → **Done**.
2. **Grant `sa-http-notifier` access to read the GCS config files:**
   * Open **Cloud Storage → Buckets → `<NOTIFIER_BUCKET>` → Permissions tab → Grant access**.
   * **New principals:** `sa-http-notifier@<PROJECT_ID>.iam.gserviceaccount.com`
   * **Role:** `Storage Object Viewer` → **Save**.
3. **Create Pub/Sub Invoker SA (`sa-pubsub-notifier-invoker`):**
   * Open **IAM & Admin → Service Accounts → Create service account**.
   * **Service account name:** `sa-pubsub-notifier-invoker` → **Create and continue** → **Done**.
4. **Allow Pub/Sub Service Agent to mint OIDC tokens for `sa-pubsub-notifier-invoker`:**
   * Click **`sa-pubsub-notifier-invoker`** → **Permissions tab → Grant access**.
   * **New principals:** `service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com` *(find your Project Number on the Cloud Overview Dashboard)*
   * **Role:** `Service Account Token Creator` → **Save**.

#### Option B: `gcloud` CLI
```bash
# 1. Runtime SA for Cloud Run HTTP Notifier
gcloud iam service-accounts create sa-http-notifier \
  --display-name="Cloud Build HTTP Notifier Runtime SA"

export NOTIFIER_SA="sa-http-notifier@${PROJECT_ID}.iam.gserviceaccount.com"

# Allow the HTTP Notifier container to read http-notifier.yaml & http-template.json from GCS
gcloud storage buckets add-iam-policy-binding gs://${NOTIFIER_BUCKET} \
  --member="serviceAccount:${NOTIFIER_SA}" \
  --role="roles/storage.objectViewer"

# 2. Invoker SA used by Pub/Sub Push to authenticate to private Cloud Run
gcloud iam service-accounts create sa-pubsub-notifier-invoker \
  --display-name="Pub/Sub Invoker for HTTP Notifier"

export INVOKER_SA="sa-pubsub-notifier-invoker@${PROJECT_ID}.iam.gserviceaccount.com"

# Allow Pub/Sub Google-managed Service Agent to mint OIDC tokens as INVOKER_SA
gcloud iam service-accounts add-iam-policy-binding ${INVOKER_SA} \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"
```

### Step 3C: Deploy GCP's Official HTTP Notifier Image to Cloud Run

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Cloud Run → Deploy container → Service**.
2. Select **Deploy one revision from an existing container image**:
   * **Container image URL:** `us-east1-docker.pkg.dev/gcb-release/cloud-build-notifiers/http:latest`
3. Configure service settings:
   * **Service name:** `cloud-build-http-notifier`
   * **Region:** `asia-south1 (Mumbai)`
   * **Authentication:** Select **`Require authentication`**
4. Expand **Container(s), Volumes, Networking, Security**:
   * **Variables & Secrets tab → Add variable** (add both):
     * `CONFIG_PATH` = `gs://<NOTIFIER_BUCKET>/notifiers/http-notifier.yaml`
     * `PROJECT_ID` = `<PROJECT_ID>`
   * **Security tab → Service account:** Select **`sa-http-notifier@<PROJECT_ID>.iam.gserviceaccount.com`**.
5. Click **Create** and wait for deployment to succeed. Copy the service **URL** shown at the top (e.g., `https://cloud-build-http-notifier-xxxx-el.a.run.app`).
6. Grant `sa-pubsub-notifier-invoker` permission to invoke this Cloud Run service:
   * Inside `cloud-build-http-notifier`, open the **Security tab** (or **Permissions** in Cloud Run services list → **Add Principal**).
   * **Principal:** `sa-pubsub-notifier-invoker@<PROJECT_ID>.iam.gserviceaccount.com`
   * **Role:** `Cloud Run Invoker` → **Save**.

#### Option B: `gcloud` CLI
```bash
gcloud run deploy cloud-build-http-notifier \
  --image=us-east1-docker.pkg.dev/gcb-release/cloud-build-notifiers/http:latest \
  --region=${REGION} \
  --platform=managed \
  --service-account=${NOTIFIER_SA} \
  --no-allow-unauthenticated \
  --set-env-vars="CONFIG_PATH=gs://${NOTIFIER_BUCKET}/notifiers/http-notifier.yaml,PROJECT_ID=${PROJECT_ID}"

gcloud run services add-iam-policy-binding cloud-build-http-notifier \
  --region=${REGION} \
  --member="serviceAccount:${INVOKER_SA}" \
  --role="roles/run.invoker"

export NOTIFIER_RUN_URL=$(gcloud run services describe cloud-build-http-notifier \
  --region=${REGION} \
  --format='value(status.url)')
echo "NOTIFIER_RUN_URL=$NOTIFIER_RUN_URL"
```

### Step 3D: Connect `cloud-builds` Pub/Sub Topic to Cloud Run HTTP Notifier

#### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Pub/Sub → Subscriptions → Create subscription**.
2. Set:
   * **Subscription ID:** `cloud-build-http-notifier-sub`
   * **Select a Cloud Pub/Sub topic:** `projects/<PROJECT_ID>/topics/cloud-builds`
   * **Delivery type:** **`Push`**
   * **Endpoint URL:** Paste the Cloud Run URL from Step 3C (`https://cloud-build-http-notifier-...a.run.app`)
   * Check **`Enable authentication`**
   * **Service account:** Select `sa-pubsub-notifier-invoker@<PROJECT_ID>.iam.gserviceaccount.com`
   * **Acknowledgement deadline:** `20` seconds
3. Click **Create**.

#### Option B: `gcloud` CLI
```bash
gcloud pubsub subscriptions create cloud-build-http-notifier-sub \
  --topic=cloud-builds \
  --push-endpoint="${NOTIFIER_RUN_URL}" \
  --push-auth-service-account="${INVOKER_SA}" \
  --ack-deadline=20
```

> **Note when updating `http-notifier.yaml`:** `cloud-build-notifiers/http` reads `CONFIG_PATH` at container startup. After uploading an updated `http-notifier.yaml` to GCS (for example, when your `ngrok` URL changes), deploy a new revision:
> * **Console UI:** Open **Cloud Run → `cloud-build-http-notifier` → Edit & deploy new revision → Deploy** (or bump a dummy env var like `CONFIG_VERSION`).
> * **CLI:**
>   ```bash
>   gcloud run services update cloud-build-http-notifier \
>     --region=${REGION} \
>     --update-env-vars="CONFIG_VERSION=$(date +%s)"
>   ```

---

## Testing Both Success & Failure End-to-End

Once all 3 ways are wired up, run a build and watch `http://localhost:4500`:

### Option A: GCP Console UI (Visual Steps)
1. Open **GCP Console → Cloud Build → Triggers**.
2. Set the region dropdown at the top to **`asia-south1`**.
3. Click **Run** on `deploy-backend` or `frontend-ciicd` (select branch `main` → **Run trigger**).
4. Open **Cloud Build → History** (`asia-south1`) to watch the build status change to `Success` or `Failed`.

### Option B: `gcloud` CLI (Quick Standalone Success & Failure Tests)

#### Test 1: Trigger a Successful Build
```bash
# Option 1: Run an existing Cloud Build trigger (e.g., deploy-backend)
gcloud builds triggers run deploy-backend --branch=main --region=${REGION}

# Option 2: Quick standalone success build in asia-south1
gcloud builds submit --no-source --region=${REGION} \
  --config=/dev/stdin <<'EOF'
steps:
  - name: 'gcr.io/cloud-builders/gcloud'
    entrypoint: 'bash'
    args: ['-c', 'echo "Simulated Cloud Build SUCCESS"']
options:
  logging: CLOUD_LOGGING_ONLY
EOF
```

#### Test 2: Trigger a Failed Build
```bash
# Option 1: Make your real deploy-backend trigger fail safely (fails on docker push before gcloud run deploy; no code changes)
gcloud builds triggers run deploy-backend \
  --branch=main \
  --region=${REGION} \
  --substitutions=_REPO=nonexistent-repo-fail-test

# Option 2: Quick standalone failure build in asia-south1
gcloud builds submit --no-source --region=${REGION} \
  --config=/dev/stdin <<'EOF'
steps:
  - name: 'gcr.io/cloud-builders/gcloud'
    entrypoint: 'bash'
    args: ['-c', 'echo "Simulated Cloud Build FAILURE" && exit 1']
options:
  logging: CLOUD_LOGGING_ONLY
EOF
```

*(Console UI tip for Option 1: Under **Cloud Build → Triggers → `deploy-backend` → Run**, expand **Substitution variables** and set `_REPO` = `nonexistent-repo-fail-test`.)*

Watch the React dashboard at `http://localhost:4500`:
- `/webhooks/pubsub` and `/webhooks/http-notifier` will update within seconds.
- `/webhooks/alert` will fire shortly after the Cloud Monitoring evaluation window triggers.

*(Tip: Even if your GitHub triggers such as `deploy-backend` are disabled for automatic pushes, manual `Run` or `gcloud builds submit --no-source` still runs and fires all configured notifications.)*

---

## Real Payload Structures (Reference for Building Your Own Webhook)

If you are building your own webhook consumer instead of using this demo UI, here are the exact JSON structures GCP sends to each endpoint (based on real `deploy-backend` trigger runs).

### 1. Way 1 — Pub/Sub Push (`POST /webhooks/pubsub`) *(Recommended)*

Your webhook **must return HTTP `200`/`204`** to acknowledge delivery.

#### Mode A (Recommended): Unwrapped + Transformed Raw JSON (`no-wrapper` + JavaScript UDF)
With **Payload Unwrapping + Write Metadata** and the `formatCloudBuild` UDF enabled in Step 1B, GCP sends clean unwrapped JSON directly with `Content-Type: application/json` and puts Pub/Sub metadata in `x-goog-pubsub-*` headers:

**Observed HTTP Headers:**
```json
{
  "content-type": "application/json",
  "user-agent": "APIs-Google; (+https://developers.google.com/webmasters/APIs-Google.html)",
  "x-goog-pubsub-message-id": "22383567637310283",
  "x-goog-pubsub-publish-time": "2026-12-17T18:07:50.145Z",
  "x-goog-pubsub-subscription-name": "projects/your-gcp-project-id/subscriptions/cloud-builds-demo-push"
}
```

**Observed Success Payload (`deploy-backend` trigger):**
```json
{
  "cloud": "GCP",
  "projectId": "your-gcp-project-id",
  "buildId": "5593ac6b-bb99-4171-bdfb-ded6a5022d8f",
  "status": "SUCCESS",
  "triggerName": "deploy-backend",
  "branch": "main",
  "commitSha": "690ba17",
  "logUrl": "https://console.cloud.google.com/cloud-build/builds;region=asia-south1/5593ac6b-bb99-4171-bdfb-ded6a5022d8f?project=123456789012",
  "startTime": "2026-12-17T18:05:38.399715564Z",
  "finishTime": "2026-12-17T18:07:50.021548Z"
}
```

**Observed Failure Payload (`deploy-backend` trigger):**
```json
{
  "cloud": "GCP",
  "projectId": "your-gcp-project-id",
  "buildId": "c37d8820-9ac3-457a-b97b-ea9bc9a32291",
  "status": "FAILURE",
  "triggerName": "deploy-backend",
  "branch": "main",
  "commitSha": "690ba17",
  "logUrl": "https://console.cloud.google.com/cloud-build/builds;region=asia-south1/c37d8820-9ac3-457a-b97b-ea9bc9a32291?project=123456789012",
  "startTime": "2026-12-17T18:10:25.722892457Z",
  "finishTime": "2026-12-17T18:10:58.274717Z"
}
```

#### Mode B (Default Without Unwrapping): Standard Wrapped Envelope
If Payload Unwrapping is **not** enabled, Pub/Sub wraps the Base64-encoded Cloud Build `Build` JSON inside `message.data`:
```json
{
  "message": {
    "attributes": {
      "buildId": "5593ac6b-bb99-4171-bdfb-ded6a5022d8f",
      "status": "SUCCESS"
    },
    "data": "<BASE64_ENCODED_CLOUD_BUILD_JSON>",
    "messageId": "136969346945",
    "publishTime": "2026-12-17T18:07:50.145Z"
  },
  "subscription": "projects/your-gcp-project-id/subscriptions/cloud-builds-demo-push"
}
```

#### Full Raw `Build` JSON Fields Available Inside `formatCloudBuild` (or Decoded `message.data`)
```json
{
  "id": "5593ac6b-bb99-4171-bdfb-ded6a5022d8f",
  "projectId": "your-gcp-project-id",
  "status": "SUCCESS",
  "buildTriggerId": "c41c5afc-ee62-4bb8-8472-3fcde82b15cd",
  "createTime": "2026-12-17T18:05:35.000Z",
  "startTime": "2026-12-17T18:05:38.399Z",
  "finishTime": "2026-12-17T18:07:50.021Z",
  "logUrl": "https://console.cloud.google.com/cloud-build/builds;region=asia-south1/5593ac6b-bb99-4171-bdfb-ded6a5022d8f?project=123456789012",
  "substitutions": {
    "TRIGGER_NAME": "deploy-backend",
    "BRANCH_NAME": "main",
    "SHORT_SHA": "690ba17",
    "COMMIT_SHA": "690ba17..."
  },
  "results": {
    "images": [
      { "name": "asia-south1-docker.pkg.dev/your-gcp-project-id/app-images/backend:690ba17..." }
    ]
  },
  "steps": [
    { "id": "build-backend", "name": "gcr.io/cloud-builders/docker", "status": "SUCCESS" },
    { "id": "push-backend", "name": "gcr.io/cloud-builders/docker", "status": "SUCCESS" },
    { "id": "deploy-backend", "name": "gcr.io/google.com/cloudsdktool/cloud-sdk", "status": "SUCCESS" }
  ]
}
```

### 2. Way 2 — Cloud Monitoring Alert (`POST /webhooks/alert`)

When a **triggered** Cloud Build pipeline runs, GCP includes `resource.labels.build_id` and `resource.labels.build_trigger_id` (trigger UUID). Note that `state` is `"open"` on trigger, and a follow-up `"state": "closed"` webhook may arrive after the metric window drops back to `0`.

#### Real Observed Success Alert Payload (`deploy-backend` trigger)
```bash
curl -X POST http://localhost:4500/webhooks/alert \
  -H "Content-Type: application/json" \
  -d '{
    "version": "1.2",
    "incident": {
      "condition": {
        "conditionThreshold": {
          "aggregations": [
            { "alignmentPeriod": "60s", "perSeriesAligner": "ALIGN_COUNT" }
          ],
          "comparison": "COMPARISON_GT",
          "duration": "0s",
          "filter": "resource.type = \"build\" AND metric.type = \"logging.googleapis.com/user/cloudbuild_build_successes\"",
          "trigger": { "count": 1 }
        },
        "displayName": "Cloud Build - logging/user/cloudbuild_build_successes",
        "name": "projects/your-gcp-project-id/alertPolicies/309392312822940350/conditions/309392312822942797"
      },
      "condition_name": "Cloud Build - logging/user/cloudbuild_build_successes",
      "ended_at": null,
      "incident_id": "0.testsuccess01",
      "metadata": { "system_labels": {}, "user_labels": {} },
      "metric": {
        "displayName": "logging/user/cloudbuild_build_successes",
        "labels": { "log": "cloudbuild" },
        "type": "logging.googleapis.com/user/cloudbuild_build_successes"
      },
      "observed_value": "1.000",
      "policy_name": "Cloud Build Success Alert",
      "resource": {
        "labels": {
          "build_id": "5d5a4696-51fe-4503-a3ab-18e8284310da",
          "build_trigger_id": "c41c5afc-ee62-4bb8-8472-3fcde82b15cd",
          "project_id": "your-gcp-project-id"
        },
        "type": "build"
      },
      "resource_id": "",
      "resource_name": "your-gcp-project-id Cloud Build labels {project_id=your-gcp-project-id, build_id=5d5a4696-51fe-4503-a3ab-18e8284310da, build_trigger_id=c41c5afc-ee62-4bb8-8472-3fcde82b15cd}",
      "resource_type_display_name": "Cloud Build",
      "scoping_project_id": "your-gcp-project-id",
      "scoping_project_number": 123456789012,
      "severity": "No severity",
      "started_at": 1797528125,
      "state": "open",
      "summary": "logging/user/cloudbuild_build_successes for your-gcp-project-id Cloud Build labels {project_id=your-gcp-project-id, build_id=5d5a4696-51fe-4503-a3ab-18e8284310da, build_trigger_id=c41c5afc-ee62-4bb8-8472-3fcde82b15cd} with metric labels {log=cloudbuild} is above the threshold of 0.000 with a value of 1.000.",
      "threshold_value": "0",
      "url": "https://console.cloud.google.com/monitoring/alerting/alerts/0.testsuccess01?channelType=webhook&project=your-gcp-project-id"
    }
  }'
```

#### Real Observed Failure Alert Payload (`deploy-backend` trigger)
```bash
curl -X POST http://localhost:4500/webhooks/alert \
  -H "Content-Type: application/json" \
  -d '{
    "version": "1.2",
    "incident": {
      "condition": {
        "conditionThreshold": {
          "aggregations": [
            { "alignmentPeriod": "60s", "perSeriesAligner": "ALIGN_COUNT" }
          ],
          "comparison": "COMPARISON_GT",
          "duration": "0s",
          "filter": "resource.type = \"build\" AND metric.type = \"logging.googleapis.com/user/cloudbuild_build_failures\"",
          "trigger": { "count": 1 }
        },
        "displayName": "Cloud Build - logging/user/cloudbuild_build_failures",
        "name": "projects/your-gcp-project-id/alertPolicies/4421478196953839701/conditions/4421478196953839356"
      },
      "condition_name": "Cloud Build - logging/user/cloudbuild_build_failures",
      "ended_at": null,
      "incident_id": "0.testfailure01",
      "metadata": { "system_labels": {}, "user_labels": {} },
      "metric": {
        "displayName": "logging/user/cloudbuild_build_failures",
        "labels": { "log": "cloudaudit.googleapis.com/activity" },
        "type": "logging.googleapis.com/user/cloudbuild_build_failures"
      },
      "observed_value": "1.000",
      "policy_name": "Cloud Build Failure Alert",
      "resource": {
        "labels": {
          "build_id": "b3705997-d27e-41af-bcfa-b0dc2303f81b",
          "build_trigger_id": "c41c5afc-ee62-4bb8-8472-3fcde82b15cd",
          "project_id": "your-gcp-project-id"
        },
        "type": "build"
      },
      "resource_id": "",
      "resource_name": "your-gcp-project-id Cloud Build labels {project_id=your-gcp-project-id, build_id=b3705997-d27e-41af-bcfa-b0dc2303f81b, build_trigger_id=c41c5afc-ee62-4bb8-8472-3fcde82b15cd}",
      "resource_type_display_name": "Cloud Build",
      "scoping_project_id": "your-gcp-project-id",
      "scoping_project_number": 123456789012,
      "severity": "No severity",
      "started_at": 1797528588,
      "state": "open",
      "summary": "logging/user/cloudbuild_build_failures for your-gcp-project-id Cloud Build labels {project_id=your-gcp-project-id, build_id=b3705997-d27e-41af-bcfa-b0dc2303f81b, build_trigger_id=c41c5afc-ee62-4bb8-8472-3fcde82b15cd} with metric labels {log=cloudaudit.googleapis.com/activity} is above the threshold of 0.000 with a value of 1.000.",
      "threshold_value": "0",
      "url": "https://console.cloud.google.com/monitoring/alerting/alerts/0.testfailure01?channelType=webhook&project=your-gcp-project-id"
    }
  }'
```

*(Note: For standalone `gcloud builds submit` runs with no trigger, `build_trigger_id` is omitted from `resource.labels`.)*

#### Important Keys to Extract (For Your Own Webhook)

| Category | JSON Key Path | Example Value / Notes |
| :--- | :--- | :--- |
| **Cloud / Service** | `incident.resource_type_display_name` / `incident.resource.type` | `"Cloud Build"` / `"build"` (GCP Cloud Monitoring schema `version`: `"1.2"`) |
| **Project** | `incident.scoping_project_id` (or `incident.resource.labels.project_id`) | `"your-gcp-project-id"` (`scoping_project_number` gives numeric project ID) |
| **Status (Pass / Failed)** | `incident.policy_name` + `incident.metric.type` + `incident.state` | Policy/metric tells **Pass** (`"Cloud Build Success Alert"` / `cloudbuild_build_successes`) vs **Failed** (`"Cloud Build Failure Alert"` / `cloudbuild_build_failures`); `incident.state` is `"open"` when fired and `"closed"` when resolved |
| **Time** | `incident.started_at`, `incident.ended_at` | Unix epoch **seconds** (e.g. `1797528125` → `new Date(started_at * 1000).toISOString()`); `ended_at` is `null` while `"open"` |
| **URL (Alert)** | `incident.url` | Direct GCP Console alert link (`https://console.cloud.google.com/monitoring/alerting/alerts/...`) |
| **URL (Build Logs)** | Constructed from `project_id` + `build_id` | Not sent directly by Alerting; build it as `https://console.cloud.google.com/cloud-build/builds;region=asia-south1/<build_id>?project=<project_id>` |
| **Build ID** | `incident.resource.labels.build_id` | Cloud Build execution UUID (e.g. `"5d5a4696-51fe-4503-a3ab-18e8284310da"`) |
| **Trigger ID** | `incident.resource.labels.build_trigger_id` | Cloud Build trigger **UUID** (not the display name; present on triggered pipelines, omitted on manual `gcloud builds submit`). Map it via `gcloud builds triggers list --region=asia-south1 --format="table(id,name)"`, call the Cloud Build API (`/builds/{build_id}` or `/triggers/{build_trigger_id}`), or use **Way 1 / Way 3** which include `TRIGGER_NAME` directly. |
| **Incident ID** | `incident.incident_id` | Unique ID (e.g. `"0.ogbjwsiu409n"`) to correlate `"open"` and `"closed"` notifications |
| **Summary & Severity** | `incident.summary`, `incident.severity` | Human-readable summary text and severity (`"No severity"`, `"Warning"`, `"Error"`, `"Critical"`) |
| **Metric & Value** | `incident.observed_value`, `incident.threshold_value`, `incident.metric.labels.log` | Count observed vs threshold (`"1.000"` > `"0"`) and source log stream (`"cloudbuild"` or `"cloudaudit.googleapis.com/activity"`) |

### 3. Way 3 — Cloud Run HTTP Notifier (`POST /webhooks/http-notifier`)

Using `gcp-configs/http-template.json`, GCP's `cloud-build-notifiers/http` container renders and POSTs a clean flat JSON object directly (no Base64 decoding required):

```json
{
  "source": "cloud-build-notifiers/http",
  "projectId": "your-gcp-project-id",
  "buildId": "5d5a4696-51fe-4503-a3ab-18e8284310da",
  "status": "SUCCESS",
  "triggerName": "deploy-backend",
  "branch": "main",
  "commitSha": "a1b2c3d",
  "logUrl": "https://console.cloud.google.com/cloud-build/builds;region=asia-south1/5d5a4696-51fe-4503-a3ab-18e8284310da?project=your-gcp-project-id",
  "createTime": "2026-12-17T17:21:10.000Z",
  "startTime": "2026-12-17T17:21:15.000Z",
  "finishTime": "2026-12-17T17:22:04.000Z"
}
```

---

## Cleanup (When Demo Is Done)

### Console UI
* **Pub/Sub → Subscriptions:** Delete `cloud-builds-demo-push` and `cloud-build-http-notifier-sub`.
* **Cloud Run:** Delete `cloud-build-http-notifier` (`asia-south1`).
* **Monitoring → Alerting:** Delete `Cloud Build Failure Alert`, `Cloud Build Success Alert`, and the `Local Demo Alert Webhook` notification channel.
* **Logging → Logs-based Metrics:** Delete `cloudbuild_build_failures` and `cloudbuild_build_successes`.
* **Cloud Storage / IAM:** Optionally delete the notifier bucket and service accounts (`sa-http-notifier`, `sa-pubsub-notifier-invoker`).

### `gcloud` CLI
```bash
gcloud pubsub subscriptions delete cloud-builds-demo-push
gcloud pubsub subscriptions delete cloud-build-http-notifier-sub
gcloud run services delete cloud-build-http-notifier --region=${REGION}
# Optionally remove alert policies, notification channel, log metrics, SAs, and GCS bucket
```
