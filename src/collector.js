'use strict';
/**
 * Colector: recibe spans por HTTP (POST /v1/spans) y los guarda en SQLite.
 * Expone API de consulta + sirve la interfaz web (vista de cascada).
 *
 * Endpoints:
 *   POST /v1/spans            { spans: [...] } o un span suelto
 *   GET  /api/traces?limit=N  lista de trazas (agregada en SQL)
 *   GET  /api/traces/:traceId detalle (spans de la traza)
 *   GET  /health
 *   GET  /                   UI
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.COLLECTOR_PORT || 3100);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'traces.db');

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS spans (
    trace_id      TEXT NOT NULL,
    span_id       TEXT NOT NULL PRIMARY KEY,
    parent_span_id TEXT,
    trace_flags   INTEGER DEFAULT 0,
    name          TEXT NOT NULL,
    service       TEXT NOT NULL DEFAULT 'unknown',
    start_ms      INTEGER NOT NULL,
    end_ms        INTEGER NOT NULL,
    duration_ms   REAL NOT NULL,
    status        TEXT NOT NULL DEFAULT 'ok',
    error_msg     TEXT,
    attributes    TEXT DEFAULT '{}',
    events        TEXT DEFAULT '[]',
    created_at    INTEGER DEFAULT (strftime('%s','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id, start_ms);
  CREATE INDEX IF NOT EXISTS idx_spans_service ON spans(service);
`);

const insertStmt = db.prepare(`
  INSERT OR REPLACE INTO spans
    (trace_id, span_id, parent_span_id, trace_flags, name, service,
     start_ms, end_ms, duration_ms, status, error_msg, attributes, events)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

function normalizeSpan(s) {
  if (!s || !s.traceId || !s.spanId || !s.name) return null;
  const durationMs = Number(s.durationMs ?? 0);
  // startMs puede venir como epoch ms; fallback a ahora.
  const endMs = Number(s.startMs ?? Date.now()) + durationMs;
  return {
    trace_id: String(s.traceId).toLowerCase(),
    span_id: String(s.spanId).toLowerCase(),
    parent_span_id: s.parentSpanId ? String(s.parentSpanId).toLowerCase() : null,
    trace_flags: s.traceFlags ? 1 : 0,
    name: String(s.name),
    service: String(s.service || 'unknown'),
    start_ms: Number(s.startMs ?? Date.now()),
    end_ms: endMs,
    duration_ms: durationMs,
    status: s.status === 'error' ? 'error' : 'ok',
    error_msg: s.errorMsg ? String(s.errorMsg) : null,
    attributes: JSON.stringify(s.attributes || {}),
    events: JSON.stringify(s.events || []),
  };
}

function storeBatch(spans) {
  let stored = 0;
  const tx = db.createTransaction ?? null;
  // node:sqlite DatabaseSync no expone createTransaction en todas las versiones;
  // usamos exec BEGIN/COMMIT manual para atomicidad.
  db.exec('BEGIN');
  try {
    for (const raw of spans) {
      const n = normalizeSpan(raw);
      if (!n) continue;
      insertStmt.run(
        n.trace_id, n.span_id, n.parent_span_id, n.trace_flags, n.name, n.service,
        n.start_ms, n.end_ms, n.duration_ms, n.status, n.error_msg, n.attributes, n.events
      );
      stored++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
  return stored;
}

function listTraces(limit = 50) {
  const rows = db.prepare(`
    SELECT trace_id,
           COUNT(*) AS span_count,
           MIN(start_ms) AS start_ms,
           MAX(end_ms) AS end_ms,
           MAX(end_ms) - MIN(start_ms) AS duration_ms,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
           GROUP_CONCAT(DISTINCT service) AS services,
           (SELECT name FROM spans s2 WHERE s2.trace_id = s.trace_id AND parent_span_id IS NULL LIMIT 1) AS root_name
    FROM spans s
    GROUP BY trace_id
    ORDER BY start_ms DESC
    LIMIT ?
  `).all(limit);
  return rows.map((r) => ({
    traceId: r.trace_id,
    rootName: r.root_name || '(sin raíz)',
    spanCount: r.span_count,
    startMs: r.start_ms,
    durationMs: r.duration_ms,
    errorCount: r.error_count,
    hasError: r.error_count > 0,
    services: (r.services || '').split(',').filter(Boolean),
  }));
}

function getTrace(traceId) {
  const spans = db.prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY start_ms ASC`).all(String(traceId).toLowerCase());
  return spans.map((r) => ({
    traceId: r.trace_id,
    spanId: r.span_id,
    parentSpanId: r.parent_span_id,
    traceFlags: r.trace_flags,
    name: r.name,
    service: r.service,
    startMs: r.start_ms,
    endMs: r.end_ms,
    durationMs: r.duration_ms,
    status: r.status,
    errorMsg: r.error_msg,
    attributes: JSON.parse(r.attributes || '{}'),
    events: JSON.parse(r.events || '[]'),
  }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 4 * 1024 * 1024) reject(new Error('payload demasiado grande'));
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

function serveStatic(req, res) {
  let urlPath = new URL(req.url, 'http://x').pathname;
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(urlPath).replace(/^\/+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return true;
  }
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
    return true;
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, traceparent');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }

  try {
    if (req.method === 'POST' && url.pathname === '/v1/spans') {
      const body = await readBody(req);
      const parsed = body ? JSON.parse(body) : {};
      const batch = Array.isArray(parsed) ? parsed : (parsed.spans || [parsed]);
      const stored = storeBatch(batch);
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stored }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/traces') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 50), 500);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ traces: listTraces(limit) }));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/traces/')) {
      const id = url.pathname.slice('/api/traces/'.length);
      const spans = getTrace(id);
      if (spans.length === 0) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'traza no encontrada' })); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ traceId: id, spans }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, db: DB_PATH }));
      return;
    }
    if (req.method === 'GET' && serveStatic(req, res)) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no encontrado' }));
  } catch (err) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`[colector] escuchando en http://localhost:${PORT} (db=${DB_PATH})`));
}

module.exports = { server, storeBatch, listTraces, getTrace, normalizeSpan };
