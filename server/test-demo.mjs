import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.TEST_PORT || 4010);
const BASE_URL = `http://localhost:${PORT}`;

const TEST_DATA_DIR = path.resolve(__dirname, '.test-data');

function startServer() {
  return new Promise((resolve, reject) => {
    const srv = spawn('node', ['src/index.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: TEST_DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      srv.kill('SIGTERM');
      reject(new Error('Server startup timed out'));
    }, 5000);

    srv.stdout.on('data', (chunk) => {
      if (chunk.toString().includes(`http://localhost:${PORT}`)) {
        clearTimeout(timer);
        resolve(srv);
      }
    });

    srv.stderr.on('data', (chunk) => process.stderr.write(chunk));
  });
}

async function postJson(endpoint, body) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `Expected 200 from ${endpoint}`);
  return res.json();
}

const srv = await startServer();

try {
  // 1. UI & Health
  const uiRes = await fetch(`${BASE_URL}/`);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.ok(html.includes('<div id="root">'), 'React index.html should be served');

  const health = await fetch(`${BASE_URL}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);
  console.log('1) Health & React UI:', health);

  // 2. Connect SSE stream to verify real-time push
  const sseController = new AbortController();
  const sseRes = await fetch(`${BASE_URL}/api/events/stream`, { signal: sseController.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';

  const collectSsePromise = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
    } catch {
      // Expected on abort
    }
  })();

  // 3. Fire all 6 demo payloads (Success + Failure for each of the 3 channels)
  const alertFail = await postJson('/webhooks/alert', {
    version: '1.2',
    incident: {
      incident_id: 'inc-fail-001',
      scoping_project_id: 'demo-gcp-project',
      state: 'open',
      severity: 'Error',
      policy_name: 'Cloud Build Failure Alert',
      condition_name: 'cloudbuild_build_failures > 0',
      summary: 'Build failed for deploy-backend in asia-south1',
      url: 'https://console.cloud.google.com/monitoring/alerting',
    },
  });

  const alertSuccess = await postJson('/webhooks/alert', {
    version: '1.2',
    incident: {
      incident_id: 'inc-ok-002',
      scoping_project_id: 'demo-gcp-project',
      state: 'open',
      severity: 'Warning',
      policy_name: 'Cloud Build Success Alert',
      condition_name: 'cloudbuild_build_successes > 0',
      summary: 'Build succeeded for deploy-backend in asia-south1',
    },
  });

  const encodeBuild = (build) => Buffer.from(JSON.stringify(build)).toString('base64');

  const pubsubSuccess = await postJson('/webhooks/pubsub', {
    subscription: 'projects/demo-gcp-project/subscriptions/cloud-builds-demo-push',
    message: {
      messageId: '1001',
      publishTime: '2026-12-17T15:00:45Z',
      attributes: { buildId: 'build-ok-111', status: 'SUCCESS' },
      data: encodeBuild({
        id: 'build-ok-111',
        projectId: 'demo-gcp-project',
        status: 'SUCCESS',
        startTime: '2026-12-17T15:00:00Z',
        finishTime: '2026-12-17T15:00:42Z',
        logUrl: 'https://console.cloud.google.com/cloud-build/builds;region=asia-south1/build-ok-111',
        substitutions: { TRIGGER_NAME: 'deploy-backend', BRANCH_NAME: 'main', SHORT_SHA: 'a1b2c3d' },
      }),
    },
  });

  const pubsubFail = await postJson('/webhooks/pubsub', {
    subscription: 'projects/demo-gcp-project/subscriptions/cloud-builds-demo-push',
    message: {
      messageId: '1002',
      publishTime: '2026-12-17T15:02:15Z',
      attributes: { buildId: 'build-err-222', status: 'FAILURE' },
      data: encodeBuild({
        id: 'build-err-222',
        projectId: 'demo-gcp-project',
        status: 'FAILURE',
        startTime: '2026-12-17T15:01:30Z',
        finishTime: '2026-12-17T15:02:14Z',
        logUrl: 'https://console.cloud.google.com/cloud-build/builds;region=asia-south1/build-err-222',
        substitutions: { TRIGGER_NAME: 'frontend-ciicd', BRANCH_NAME: 'main', SHORT_SHA: 'd4e5f6a' },
      }),
    },
  });

  const notifierSuccess = await postJson('/webhooks/http-notifier', {
    source: 'cloud-build-notifiers/http',
    projectId: 'demo-gcp-project',
    buildId: 'build-ok-333',
    status: 'SUCCESS',
    triggerName: 'deploy-backend',
    branch: 'main',
    commitSha: '1122334',
    startTime: '2026-12-17T15:03:00Z',
    finishTime: '2026-12-17T15:03:35Z',
  });

  const notifierFail = await postJson('/webhooks/http-notifier', {
    source: 'cloud-build-notifiers/http',
    projectId: 'demo-gcp-project',
    buildId: 'build-err-444',
    status: 'FAILURE',
    triggerName: 'frontend-ciicd',
    branch: 'main',
    commitSha: '5566778',
    startTime: '2026-12-17T15:04:00Z',
    finishTime: '2026-12-17T15:04:19Z',
  });

  const pubsubUnwrappedRes = await fetch(`${BASE_URL}/webhooks/pubsub`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: JSON.stringify({
      cloud: 'GCP',
      status: 'SUCCESS',
      buildId: 'build-unwrap-999',
      triggerName: 'deploy-backend',
      branch: 'main',
      commitSha: '9988776',
    }),
  });
  assert.equal(pubsubUnwrappedRes.status, 200);
  const pubsubUnwrapped = await pubsubUnwrappedRes.json();

  console.log('2) POST /webhooks/alert:', { fail: alertFail.status, success: alertSuccess.status });
  console.log('3) POST /webhooks/pubsub:', { success: pubsubSuccess.status, fail: pubsubFail.status, unwrapped: pubsubUnwrapped.status });
  console.log('4) POST /webhooks/http-notifier:', { success: notifierSuccess.status, fail: notifierFail.status });

  // Give SSE stream a moment to flush, then close
  await new Promise((r) => setTimeout(r, 150));
  sseController.abort();
  await collectSsePromise;

  const webhookEventCount = (sseBuffer.match(/event: webhook/g) || []).length;
  assert.equal(webhookEventCount, 7, `Expected 7 SSE webhook events, got ${webhookEventCount}`);
  console.log(`5) SSE real-time stream delivered ${webhookEventCount}/7 events`);

  // 4. Verify REST retrieval and channel filters
  const all = await fetch(`${BASE_URL}/api/events`).then((r) => r.json());
  assert.equal(all.total, 7);
  assert.equal((await fetch(`${BASE_URL}/api/events?channel=alert`).then((r) => r.json())).events.length, 2);
  assert.equal((await fetch(`${BASE_URL}/api/events?channel=pubsub`).then((r) => r.json())).events.length, 3);
  assert.equal((await fetch(`${BASE_URL}/api/events?channel=http-notifier`).then((r) => r.json())).events.length, 2);
  console.log('6) Channel filters verified: 2 alert, 3 pubsub (incl. unwrapped), 2 http-notifier');

  // 5. Clear test events
  await fetch(`${BASE_URL}/api/events`, { method: 'DELETE' });
  const afterClear = await fetch(`${BASE_URL}/api/events`).then((r) => r.json());
  assert.equal(afterClear.total, 0);
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  console.log('7) Cleanup verified (total=0). All demo checks passed!');
} finally {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  srv.kill('SIGTERM');
}

