import { useEffect, useMemo, useState } from 'react';

const CHANNELS = [
  {
    id: 'pubsub',
    name: '1. Pub/Sub Push (Recommended)',
    path: '/webhooks/pubsub',
    flow: 'Cloud Build → cloud-builds Topic → Push (Unwrapped + UDF)',
    accent: 'sky',
  },
  {
    id: 'alert',
    name: '2. Cloud Monitoring Alert',
    path: '/webhooks/alert',
    flow: 'Cloud Build Logs → Log-Based Alert → Webhook Channel',
    accent: 'amber',
  },
  {
    id: 'http-notifier',
    name: '3. HTTP Notifier (Cloud Run)',
    path: '/webhooks/http-notifier',
    flow: 'Cloud Build → cloud-builds → Cloud Run HTTP Notifier',
    accent: 'violet',
  },
];

function buildSimulatedPayload(channel, outcome) {
  const now = new Date();
  const buildId = `demo-${Math.random().toString(16).slice(2, 10)}-4a1b-9c2d-${Date.now().toString().slice(-6)}`;
  const isSuccess = outcome === 'SUCCESS';
  const status = isSuccess ? 'SUCCESS' : 'FAILURE';
  const triggerName = isSuccess ? 'deploy-backend' : 'frontend-ciicd';

  if (channel === 'alert') {
    return {
      version: '1.2',
      incident: {
        incident_id: `inc-${Date.now()}`,
        scoping_project_id: 'your-gcp-project-id',
        url: 'https://console.cloud.google.com/monitoring/alerting',
        started_at: Math.floor(now.getTime() / 1000),
        ended_at: isSuccess ? Math.floor(now.getTime() / 1000) + 15 : null,
        state: isSuccess ? 'closed' : 'open',
        severity: isSuccess ? 'Warning' : 'Error',
        policy_name: isSuccess ? 'Cloud Build Success Alert' : 'Cloud Build Failure Alert',
        condition_name: `Cloud Build status == ${status}`,
        summary: `Build ${buildId.slice(0, 12)} (${triggerName}) finished with ${status} in asia-south1.`,
        resource: {
          type: 'build',
          labels: {
            project_id: 'your-gcp-project-id',
            build_id: buildId,
            build_trigger_id: triggerName,
          },
        },
      },
    };
  }

  const buildResource = {
    id: buildId,
    projectId: 'your-gcp-project-id',
    status,
    buildTriggerId: triggerName,
    createTime: new Date(now.getTime() - 48000).toISOString(),
    startTime: new Date(now.getTime() - 45000).toISOString(),
    finishTime: now.toISOString(),
    logUrl: `https://console.cloud.google.com/cloud-build/builds;region=asia-south1/${buildId}?project=your-gcp-project-id`,
    substitutions: {
      TRIGGER_NAME: triggerName,
      BRANCH_NAME: 'main',
      SHORT_SHA: 'a1b2c3d',
      COMMIT_SHA: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    },
    results: {
      images: isSuccess
        ? [{ name: 'asia-south1-docker.pkg.dev/your-gcp-project-id/demo/backend:a1b2c3d' }]
        : [],
    },
    steps: [
      { name: 'gcr.io/cloud-builders/docker', args: ['build', './back-end'] },
      { name: 'gcr.io/cloud-builders/gcloud', args: ['run', 'deploy', 'express-backend'] },
    ],
  };

  if (channel === 'pubsub') {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(buildResource));
    let binary = '';
    for (const byte of jsonBytes) binary += String.fromCharCode(byte);
    const base64Data = btoa(binary);

    return {
      message: {
        attributes: {
          buildId,
          status,
        },
        data: base64Data,
        messageId: String(Date.now()),
        publishTime: now.toISOString(),
      },
      subscription: 'projects/your-gcp-project-id/subscriptions/cloud-builds-webhook-sub',
    };
  }

  return {
    source: 'cloud-build-notifiers/http',
    projectId: buildResource.projectId,
    buildId: buildResource.id,
    status: buildResource.status,
    triggerName,
    branch: 'main',
    commitSha: 'a1b2c3d',
    logUrl: buildResource.logUrl,
    createTime: buildResource.createTime,
    startTime: buildResource.startTime,
    finishTime: buildResource.finishTime,
    images: buildResource.results.images.map((i) => i.name),
  };
}

function formatTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function EventCard({ event, expanded, onToggle }) {
  const [tab, setTab] = useState('decoded');

  const activeJson = useMemo(() => {
    if (tab === 'summary') return event.summary;
    if (tab === 'raw') return event.rawBody;
    if (tab === 'headers') return event.headers;
    return event.decodedPayload;
  }, [tab, event]);

  return (
    <article className={`event-card tone-${event.tone}`}>
      <div className="event-header" onClick={onToggle} role="button" tabIndex={0}>
        <div className="event-badges">
          <span className={`pill channel-${event.channel}`}>{event.channelLabel}</span>
          <span className={`pill status-${event.tone}`}>{event.status}</span>
          {event.simulated && <span className="pill simulated">Simulated</span>}
        </div>

        <div className="event-meta">
          {event.duration && <span className="meta-chip">{event.duration}</span>}
          <span className="timestamp">{formatTime(event.receivedAt)}</span>
          <span className="chevron">{expanded ? '▲' : '▼'}</span>
        </div>
      </div>

      <div className="event-body" onClick={onToggle} role="button" tabIndex={0}>
        <div className="event-title">{event.title}</div>
        <div className="event-subtitle">{event.subtitle}</div>
        <div className="event-facts">
          {event.projectId && <span>Project: <code>{event.projectId}</code></span>}
          {event.buildId && <span>Build: <code>{event.buildId.slice(0, 12)}</code></span>}
          {event.logUrl && (
            <a
              href={event.logUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
            >
              Open GCP Console ↗
            </a>
          )}
        </div>
      </div>

      {expanded && (
        <div className="inspector">
          <div className="inspector-tabs">
            {[
              { id: 'decoded', label: 'Decoded Payload' },
              { id: 'summary', label: 'Parsed Summary' },
              { id: 'raw', label: 'Raw Body' },
              { id: 'headers', label: 'Headers' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                className={tab === t.id ? 'active' : ''}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <pre className="json-view">{JSON.stringify(activeJson, null, 2)}</pre>
        </div>
      )}
    </article>
  );
}

export default function App() {
  const [events, setEvents] = useState([]);
  const [filter, setFilter] = useState('all');
  const [connected, setConnected] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [copiedPath, setCopiedPath] = useState(null);
  const [busySim, setBusySim] = useState(false);
  const [baseUrl, setBaseUrl] = useState(() => {
    const saved = localStorage.getItem('webhook_base_url');
    if (saved) return saved;
    return window.location.origin;
  });

  useEffect(() => {
    localStorage.setItem('webhook_base_url', baseUrl);
  }, [baseUrl]);

  useEffect(() => {
    const source = new EventSource('/api/events/stream');

    source.addEventListener('init', (e) => {
      const data = JSON.parse(e.data);
      setEvents(data.events || []);
      setConnected(true);
    });

    source.addEventListener('webhook', (e) => {
      const newEvent = JSON.parse(e.data);
      setEvents((prev) => [newEvent, ...prev].slice(0, 100));
      setExpandedId(newEvent.id);
    });

    source.addEventListener('clear', () => {
      setEvents([]);
      setExpandedId(null);
    });

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);

    return () => source.close();
  }, []);

  const counts = useMemo(() => {
    const result = { all: events.length, alert: 0, pubsub: 0, 'http-notifier': 0 };
    for (const ev of events) {
      if (result[ev.channel] !== undefined) result[ev.channel] += 1;
    }
    return result;
  }, [events]);

  const visibleEvents = useMemo(() => {
    if (filter === 'all') return events;
    return events.filter((e) => e.channel === filter);
  }, [events, filter]);

  const cleanBase = baseUrl.replace(/\/+$/, '');

  async function copyUrl(channel) {
    const fullUrl = `${cleanBase}${channel.path}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopiedPath(channel.path);
      setTimeout(() => setCopiedPath(null), 1500);
    } catch {
      // Clipboard blocked in non-HTTPS context
    }
  }

  async function simulate(channel, outcome) {
    setBusySim(true);
    try {
      await fetch(`/webhooks/${channel}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-demo-simulated': 'true',
        },
        body: JSON.stringify(buildSimulatedPayload(channel, outcome)),
      });
    } finally {
      setBusySim(false);
    }
  }

  async function clearAll() {
    await fetch('/api/events', { method: 'DELETE' });
  }

  return (
    <div className="page">
      <header className="topbar">
        <div>
          <h1>Cloud Build Notification Demo</h1>
          <p className="subtitle">
            Live webhook receiver for Alerting, Pub/Sub Push, and Cloud Run HTTP Notifier via ngrok
          </p>
        </div>
        <div className={`stream-pill ${connected ? 'online' : 'offline'}`}>
          <span className="dot" />
          {connected ? 'Live Stream Connected' : 'Reconnecting...'}
        </div>
      </header>

      <section className="ngrok-bar">
        <label htmlFor="ngrok-url">Public Base URL (paste your ngrok HTTPS URL):</label>
        <div className="ngrok-input-row">
          <input
            id="ngrok-url"
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://xxxx-xx-xx.ngrok-free.app"
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setBaseUrl(window.location.origin)}
          >
            Use Current Origin
          </button>
        </div>
      </section>

      <section className="channel-grid">
        {CHANNELS.map((ch) => {
          const fullUrl = `${cleanBase}${ch.path}`;
          return (
            <div key={ch.id} className={`channel-card accent-${ch.accent}`}>
              <div className="channel-card-top">
                <h2>{ch.name}</h2>
                <span className="count-badge">{counts[ch.id]}</span>
              </div>
              <p className="flow-label">{ch.flow}</p>
              <div className="endpoint-box">
                <code>POST {fullUrl}</code>
                <button type="button" onClick={() => copyUrl(ch)}>
                  {copiedPath === ch.path ? 'Copied!' : 'Copy'}
                </button>
              </div>
              <div className="sim-row">
                <button
                  type="button"
                  disabled={busySim}
                  className="btn-sim success"
                  onClick={() => simulate(ch.id, 'SUCCESS')}
                >
                  Test Success
                </button>
                <button
                  type="button"
                  disabled={busySim}
                  className="btn-sim failure"
                  onClick={() => simulate(ch.id, 'FAILURE')}
                >
                  Test Failure
                </button>
              </div>
            </div>
          );
        })}
      </section>

      <section className="feed-section">
        <div className="feed-toolbar">
          <div className="filter-tabs">
            {[
              { id: 'all', label: `All (${counts.all})` },
              { id: 'pubsub', label: `Pub/Sub (${counts.pubsub})` },
              { id: 'alert', label: `Alert (${counts.alert})` },
              { id: 'http-notifier', label: `HTTP Notifier (${counts['http-notifier']})` },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                className={filter === t.id ? 'active' : ''}
                onClick={() => setFilter(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <button type="button" className="btn-danger" onClick={clearAll} disabled={events.length === 0}>
            Clear Events
          </button>
        </div>

        {visibleEvents.length === 0 ? (
          <div className="empty-state">
            <p>No webhook events received yet.</p>
            <p className="muted">
              Trigger a Cloud Build deploy in GCP, click a <strong>Test Success / Failure</strong> button above, or send a POST request to one of the 3 endpoints.
            </p>
          </div>
        ) : (
          <div className="event-list">
            {visibleEvents.map((ev) => (
              <EventCard
                key={ev.id}
                event={ev}
                expanded={expandedId === ev.id}
                onToggle={() => setExpandedId((prev) => (prev === ev.id ? null : ev.id))}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

