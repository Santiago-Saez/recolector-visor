'use strict';
// Servicio A — "frontend": raíz de la traza. GET /checkout[?fail=db]
const http = require('node:http');
const { Tracer, fetchWithTracing } = require('../src/tracer');

const PORT = Number(process.env.PORT || 3101);
const DOWNSTREAM = process.env.SERVICE_B_URL || 'http://localhost:3102';
const tracer = new Tracer({ serviceName: 'frontend', collectorUrl: process.env.COLLECTOR_URL || 'http://localhost:3100' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/checkout' && url.pathname !== '/') { res.writeHead(404).end('{}'); return; }

  const remote = tracer.extract(req.headers); // respeta traceparent entrante si existe
  const span = tracer.startSpan('GET frontend.checkout', { remoteContext: remote || undefined });
  span.setAttribute('http.method', 'GET').setAttribute('http.route', '/checkout')
      .setAttribute('enduser.id', 'demo-123');

  tracer.withSpan(span, async () => {
    try {
      await sleep(10 + Math.floor(Math.random() * 20));
      const qs = url.searchParams.get('fail') ? `?fail=${url.searchParams.get('fail')}` : '';
      const child = tracer.startSpan('fetch api.process');
      let downstream;
      try {
        const r = await fetchWithTracing(tracer, child, `${DOWNSTREAM}/process${qs}`);
        downstream = await r.json().catch(() => ({}));
        child.setAttribute('http.status', r.status);
        if (!r.ok) throw new Error(`api respondió ${r.status}`);
      } catch (e) {
        child.setError(e);
        throw e;
      } finally {
        child.end();
      }
      span.setAttribute('checkout.total', 42.5);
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

server.listen(PORT, () => console.log(`[frontend] :${PORT} -> ${DOWNSTREAM}`));
