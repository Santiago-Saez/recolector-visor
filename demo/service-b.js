'use strict';
// Servicio B — "api": trabajo rápido (~50ms) + llama al servicio lento.
// GET /process[?fail=db]
const http = require('node:http');
const { Tracer, fetchWithTracing } = require('../src/tracer');

const PORT = Number(process.env.PORT || 3102);
const DOWNSTREAM = process.env.SERVICE_C_URL || 'http://localhost:3103';
const tracer = new Tracer({ serviceName: 'api', collectorUrl: process.env.COLLECTOR_URL || 'http://localhost:3100' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/process') { res.writeHead(404).end('{}'); return; }

  const remote = tracer.extract(req.headers);
  const span = tracer.startSpan('GET api.process', { remoteContext: remote });
  span.setAttribute('http.method', 'GET').setAttribute('http.route', '/process');

  tracer.withSpan(span, async () => {
    try {
      await sleep(30 + Math.floor(Math.random() * 40)); // trabajo propio rápido
      span.setAttribute('api.items', 3);

      const qs = url.searchParams.get('fail') ? `?fail=${url.searchParams.get('fail')}` : '';
      const child = tracer.startSpan('fetch pagos.charge');
      let downstream;
      try {
        const r = await fetchWithTracing(tracer, child, `${DOWNSTREAM}/charge${qs}`);
        downstream = await r.json().catch(() => ({}));
        child.setAttribute('http.status', r.status);
        if (!r.ok) throw new Error(`pagos respondió ${r.status}: ${downstream.error || ''}`);
        span.setAttribute('pagos.latency_ms', downstream.latencyMs);
      } catch (e) {
        child.setError(e);
        throw e;
      } finally {
        child.end();
      }

      span.end();
      await tracer.flush().catch(() => {});
      res.writeHead(200, { 'content-type': 'application/json', traceparent: span.traceparent() });
      res.end(JSON.stringify({ ok: true, traceId: span.traceId, downstream }));
    } catch (err) {
      span.setError(err);
      span.end();
      await tracer.flush().catch(() => {});
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(err.message || err), traceId: span.traceId }));
    }
  });
});

server.listen(PORT, () => console.log(`[api] :${PORT} -> ${DOWNSTREAM}`));
