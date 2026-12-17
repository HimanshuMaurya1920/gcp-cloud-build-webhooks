import cors from 'cors';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAlertPayload,
  parseHttpNotifierPayload,
  parsePubSubPayload,
} from './parsers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 4500);
const MAX_EVENTS = Number(process.env.MAX_EVENTS || 100);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, '../data');
const DATA_FILE = path.join(DATA_DIR, 'events.json');
const CLIENT_DIST = path.resolve(__dirname, '../../client/dist');

const app = express();

app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.text({ type: ['text/*', 'application/octet-stream'], limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, _res, next) => {
  if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
    try {
      req.body = JSON.parse(req.body);
    } catch {
      // Keep raw string if not valid JSON
    }
  }
  next();
});

/** @type {Array<object>} */
let events = loadPersistedEvents();
/** @type {Set<import('express').Response>} */
const sseClients = new Set();

function loadPersistedEvents() {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_EVENTS) : [];
  } catch {
    return [];
  }
}

function persistEvents() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(events, null, 2));
  } catch (err) {
    console.error('[persist] Failed to write events.json:', err.message);
  }
}

function broadcastEvent(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function pickRelevantHeaders(headers) {
  const relevant = {};
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (
      k.startsWith('x-') ||
      k.startsWith('ce-') ||
      k === 'user-agent' ||
      k === 'content-type' ||
      k === 'host'
    ) {
      relevant[key] = value;
    }
  }
  return relevant;
}

function recordWebhookEvent(req, parsed) {
  const event = {
    id: crypto.randomUUID(),
    receivedAt: new Date().toISOString(),
    endpoint: req.originalUrl,
    method: req.method,
    simulated: req.get('x-demo-simulated') === 'true',
    headers: pickRelevantHeaders(req.headers),
    rawBody: req.body,
    ...parsed,
  };

  events = [event, ...events].slice(0, MAX_EVENTS);
  persistEvents();
  broadcastEvent('webhook', event);

  console.log(
    `[${event.receivedAt}] [${event.channel}] status=${event.status} title="${event.title}"${event.simulated ? ' (simulated)' : ''}`
  );
  return event;
}

// Health check
app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    service: 'gcp-cloud-build-webhooks',
    eventCount: events.length,
    endpoints: ['/webhooks/alert', '/webhooks/pubsub', '/webhooks/http-notifier'],
  });
});

// 1. Cloud Monitoring Alert Webhook
app.post('/webhooks/alert', (req, res) => {
  const parsed = parseAlertPayload(req.body);
  const event = recordWebhookEvent(req, parsed);
  res.status(200).json({ ok: true, id: event.id, channel: 'alert', status: event.status });
});

// 2. Pub/Sub Push Subscription (cloud-builds topic: wrapped or no-wrapper)
app.post('/webhooks/pubsub', (req, res) => {
  const parsed = parsePubSubPayload(req.body, req.headers);
  const event = recordWebhookEvent(req, parsed);
  // Pub/Sub treats 200/204 as ACK
  res.status(200).json({ ok: true, id: event.id, channel: 'pubsub', status: event.status });
});

// 3. Cloud Run HTTP Notifier (gcb-release/cloud-build-notifiers/http)
app.post('/webhooks/http-notifier', (req, res) => {
  const parsed = parseHttpNotifierPayload(req.body);
  const event = recordWebhookEvent(req, parsed);
  res.status(200).json({ ok: true, id: event.id, channel: 'http-notifier', status: event.status });
});

// Dashboard REST & SSE APIs
app.get('/api/events', (req, res) => {
  const channel = req.query.channel;
  const filtered = channel && channel !== 'all' ? events.filter((e) => e.channel === channel) : events;
  res.json({ events: filtered, total: events.length });
});

app.delete('/api/events', (_req, res) => {
  events = [];
  persistEvents();
  broadcastEvent('clear', {});
  res.json({ ok: true });
});

app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: init\ndata: ${JSON.stringify({ events })}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// Serve built React dashboard when available (single-port mode for ngrok)
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/webhooks') || req.path.startsWith('/api')) {
      return next();
    }
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.status(200).send(
      'Webhook server is running. Build the React UI (`npm run build`) or run the Vite dev server (`npm run dev:client`).'
    );
  });
}

const server = app.listen(PORT, () => {
  console.log(`Webhook receiver listening on http://localhost:${PORT}`);
  console.log('Endpoints:');
  console.log(`  POST http://localhost:${PORT}/webhooks/alert`);
  console.log(`  POST http://localhost:${PORT}/webhooks/pubsub`);
  console.log(`  POST http://localhost:${PORT}/webhooks/http-notifier`);
});

function shutdown(signal) {
  console.log(`\nReceived ${signal}, closing server...`);
  for (const res of sseClients) {
    res.end();
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

