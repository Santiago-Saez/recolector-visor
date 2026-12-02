'use strict';
// Servicio C — "pagos" (EL LENTO): simula una consulta/cobro que tarda ~800ms.
// GET /charge[?fail=db]  -> 200 { ok } | 500 { error }
const http = require('node:http');
const { Tracer, fetchWithTracing } = require('../src/tracer');

const PORT = Number(process.env.PORT || 3103);
const tracer = new Tracer({ serviceName: 'pagos', collectorUrl: process.env.COLLECTOR_URL || 'http://localhost:3100' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/charge') { res.writeHead(404).end('{}'); return; }

  const remote = tracer.extract(req.headers);
  const span = tracer.startSpan('POST pagos.charge', { remoteContext: remote });
  span.setAttribute('http.method', 'GET').setAttribute('http.route', '/charge');

  tracer.withSpan(span, async () => {
    const fail = url.searchParams.get('fail');
    // El culpable: latencia simulada de DB externa (700-900ms).
    const latency = 700 + Math.floor(Math.random() * 200);
    span.setAttribute('db.system', 'postgres').setAttribute('db.statement', 'SELECT * FROM pagos WHERE id = $1');
    await sleep(latency);
    span.setAttribute('db.latency_ms', latency);

    if (fail === 'db') {
      span.setAttribute('error.type', 'DbTimeout').addEvent('db.timeout', { latency });
      span.setError(new Error(`DbTimeout tras ${latency}ms en pagos.charge`));
      span.end();
      tracer.flush().catch(() => {});
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'DbTimeout', latencyMs: latency }));
      return;
    }
    span.setAttribute('pagos.txn', 'txn_' + span.spanId.slice(0, 8));
    span.end();
    tracer.flush().catch(() => {});
    res.writeHead(200, { 'content-type': 'application/json', traceparent: span.traceparent() });
    res.end(JSON.stringify({ ok: true, latencyMs: latency, traceId: span.traceId }));
  });
});

server.listen(PORT, () => console.log(`[pagos/lento] :${PORT} (SAMPLE_RATE=${process.env.SAMPLE_RATE || '1'})`));
