/**
 * Payload normalizers for the 3 GCP Cloud Build notification mechanisms:
 *   1. Cloud Monitoring Alert Webhook (/webhooks/alert)
 *   2. Cloud Pub/Sub Push Subscription (/webhooks/pubsub)
 *   3. Cloud Build HTTP Notifier on Cloud Run (/webhooks/http-notifier)
 */

const TERMINAL_SUCCESS = new Set(['SUCCESS']);
const TERMINAL_FAILURE = new Set(['FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']);

/**
 * Compute human-readable build duration from ISO timestamps.
 */
function formatDuration(startTime, finishTime) {
  if (!startTime || !finishTime) return null;
  const ms = Date.parse(finishTime) - Date.parse(startTime);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m ${sec}s`;
}

/**
 * Classify a Cloud Build status into a UI tone ('success' | 'failure' | 'info').
 */
function classifyBuildStatus(status) {
  const upper = String(status || '').toUpperCase();
  if (TERMINAL_SUCCESS.has(upper)) return 'success';
  if (TERMINAL_FAILURE.has(upper)) return 'failure';
  return 'info';
}

/**
 * Safely decode base64 UTF-8 JSON from a Pub/Sub push message.
 */
function decodeBase64Json(base64Str) {
  if (!base64Str || typeof base64Str !== 'string') return { decoded: null, decodeError: null };
  try {
    const utf8 = Buffer.from(base64Str, 'base64').toString('utf8');
    return { decoded: JSON.parse(utf8), decodeError: null };
  } catch (err) {
    return { decoded: null, decodeError: err.message };
  }
}

/**
 * Normalize Cloud Monitoring Alert Webhook payload (schema v1.2).
 */
export function parseAlertPayload(body) {
  const incident = body?.incident || {};
  const state = String(incident.state || 'unknown').toLowerCase();
  const policyName = incident.policy_name || 'Cloud Monitoring Alert';
  const conditionName = incident.condition_name || '';
  const summary = incident.summary || body?.message || 'Alert notification received';

  const combinedText = `${policyName} ${conditionName} ${summary}`.toUpperCase();
  let status = state === 'closed' ? 'RESOLVED' : 'OPEN';
  let tone = state === 'closed' ? 'success' : 'failure';

  if (combinedText.includes('SUCCESS') && !combinedText.includes('FAIL')) {
    status = state === 'closed' ? 'RESOLVED' : 'SUCCESS_ALERT';
    tone = 'success';
  } else if (state === 'open') {
    status = 'ALERT_OPEN';
    tone = 'failure';
  }

  return {
    channel: 'alert',
    channelLabel: 'Cloud Monitoring Alert',
    status,
    tone,
    title: policyName,
    subtitle: conditionName || summary,
    projectId: incident.scoping_project_id || incident.resource?.labels?.project_id || null,
    buildId: incident.resource?.labels?.build_id || null,
    triggerName: incident.resource?.labels?.build_trigger_id || null,
    branch: null,
    commitSha: null,
    duration: null,
    logUrl: incident.url || null,
    summary: {
      incidentId: incident.incident_id || null,
      state: incident.state || null,
      severity: incident.severity || null,
      resourceType: incident.resource?.type || incident.resource_type_display_name || null,
      startedAt: incident.started_at ? new Date(incident.started_at * 1000).toISOString() : null,
      endedAt: incident.ended_at ? new Date(incident.ended_at * 1000).toISOString() : null,
      summaryText: summary,
    },
    decodedPayload: incident,
  };
}

/**
 * Normalize Pub/Sub Push Subscription payload from the `cloud-builds` topic.
 * Supports both standard wrapped Pub/Sub envelopes (`body.message.data` base64)
 * and Payload Unwrapping (`no-wrapper`) where raw JSON is delivered in `body`.
 */
export function parsePubSubPayload(body, headers = {}) {
  const isWrapped = Boolean(body?.message);
  const message = body?.message || {};
  const attrs = message.attributes || {};
  const { decoded, decodeError } = isWrapped
    ? decodeBase64Json(message.data)
    : { decoded: typeof body === 'object' && body !== null ? body : null, decodeError: null };

  const buildObj = decoded || {};
  const subs = buildObj.substitutions || {};
  const status = attrs.status || headers['x-goog-pubsub-status'] || buildObj.status || 'UNKNOWN';
  const buildId = attrs.buildId || headers['x-goog-pubsub-buildid'] || buildObj.buildId || buildObj.id || null;
  const triggerName = buildObj.triggerName || subs.TRIGGER_NAME || buildObj.buildTriggerId || null;
  const branch = buildObj.branch || subs.BRANCH_NAME || subs.REF_NAME || buildObj.source?.repoSource?.branchName || null;
  const commitSha = buildObj.commitSha || subs.SHORT_SHA || subs.COMMIT_SHA || buildObj.sourceProvenance?.resolvedRepoSource?.commitSha || null;

  return {
    channel: 'pubsub',
    channelLabel: isWrapped ? 'Pub/Sub Push' : 'Pub/Sub Push (Unwrapped)',
    status,
    tone: classifyBuildStatus(status),
    title: triggerName ? `Trigger: ${triggerName}` : `Cloud Build ${buildId ? buildId.slice(0, 8) : ''}`.trim(),
    subtitle: [branch && `branch: ${branch}`, commitSha && `sha: ${commitSha.slice(0, 7)}`].filter(Boolean).join(' • ') || body?.subscription || 'cloud-builds topic',
    projectId: buildObj.projectId || null,
    buildId,
    triggerName,
    branch,
    commitSha,
    duration: formatDuration(buildObj.startTime, buildObj.finishTime),
    logUrl: buildObj.logUrl || null,
    summary: {
      deliveryMode: isWrapped ? 'wrapped' : 'no-wrapper',
      subscription: body?.subscription || headers['x-goog-pubsub-subscription-name'] || null,
      messageId: message.messageId || message.message_id || headers['x-goog-pubsub-message-id'] || null,
      publishTime: message.publishTime || message.publish_time || headers['x-goog-pubsub-publish-time'] || null,
      attributes: attrs,
      images: buildObj.results?.images?.map((img) => img.name) || buildObj.images || [],
      stepCount: Array.isArray(buildObj.steps) ? buildObj.steps.length : 0,
      decodeError,
    },
    decodedPayload: decoded || { rawData: message.data || body || null, decodeError },
  };
}

/**
 * Normalize Cloud Run HTTP Notifier payload (`cloud-build-notifiers/http`).
 * Supports our structured Go template (`gcp-configs/http-template.json`),
 * raw Cloud Build `Build` JSON, or simple `{ text }` payloads.
 */
export function parseHttpNotifierPayload(body) {
  const payload = body || {};
  const subs = payload.substitutions || {};
  const status = payload.status || payload.buildStatus || (payload.text ? 'NOTIFIED' : 'UNKNOWN');
  const buildId = payload.buildId || payload.id || null;
  const triggerName = payload.triggerName || subs.TRIGGER_NAME || payload.buildTriggerId || null;
  const branch = payload.branch || subs.BRANCH_NAME || subs.REF_NAME || null;
  const commitSha = payload.commitSha || subs.SHORT_SHA || subs.COMMIT_SHA || null;

  return {
    channel: 'http-notifier',
    channelLabel: 'HTTP Notifier (Cloud Run)',
    status,
    tone: status === 'NOTIFIED' ? 'info' : classifyBuildStatus(status),
    title: triggerName ? `Trigger: ${triggerName}` : `HTTP Notifier ${buildId ? buildId.slice(0, 8) : ''}`.trim(),
    subtitle: payload.text || [branch && `branch: ${branch}`, commitSha && `sha: ${commitSha.slice(0, 7)}`].filter(Boolean).join(' • ') || 'Cloud Run HTTP Notifier',
    projectId: payload.projectId || payload.project || null,
    buildId,
    triggerName,
    branch,
    commitSha,
    duration: formatDuration(payload.startTime, payload.finishTime),
    logUrl: payload.logUrl || null,
    summary: {
      notifierSource: payload.source || 'cloud-build-notifiers/http',
      images: payload.images || payload.results?.images?.map((img) => img.name) || [],
      createTime: payload.createTime || null,
      startTime: payload.startTime || null,
      finishTime: payload.finishTime || null,
      failureInfo: payload.failureInfo || null,
    },
    decodedPayload: payload,
  };
}

