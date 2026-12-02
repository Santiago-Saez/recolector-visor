'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Tracer, parseTraceparent, formatTraceparent, shouldSampleTraceId } = require('../src/tracer');
const { normalizeSpan } = require('../src/collector');

test('traceparent: roundtrip W3C', () => {
  const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const ctx = parseTraceparent(tp);
  assert.equal(ctx.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(ctx.parentId, '00f067aa0ba902b7');
  assert.equal(ctx.sampled, true);
  assert.equal(formatTraceparent(ctx.traceId, ctx.parentId, ctx.sampled), tp);
});

test('traceparent: rechaza ids inválidos', () => {
  assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
  assert.equal(parseTraceparent('basura'), null);
  assert.equal(parseTraceparent(null), null);
});

test('anidado: el hijo hereda trace-id y apunta al padre', () => {
  const exported = [];
  const tracer = new Tracer({ serviceName: 't', exporter: (s) => exported.push(s), flushIntervalMs: 0 });
  const root = tracer.startSpan('root');
  const child = tracer.startSpan('child', { parent: root });
  assert.equal(child.traceId, root.traceId);
  assert.equal(child.parentSpanId, root.spanId);
  child.end(); root.end();
  assert.equal(exported.length, 2);
});

test('propagación: inject -> extract conserva trace-id', () => {
  const exported = [];
  const a = new Tracer({ serviceName: 'a', exporter: (s) => exported.push(s), flushIntervalMs: 0 });
  const b = new Tracer({ serviceName: 'b', exporter: (s) => exported.push(s), flushIntervalMs: 0 });
  const root = a.startSpan('root');
  const headers = root.inject({});
  assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
  const remote = b.extract(headers);
  const child = b.startSpan('child', { remoteContext: remote });
  assert.equal(child.traceId, root.traceId);
  root.end(); child.end();
});

test('muestreo: rate 0 descarta, pero el error fuerza el envío', () => {
  const exported = [];
  const tracer = new Tracer({ serviceName: 't', sampleRate: 0, exporter: (s) => exported.push(s), flushIntervalMs: 0 });
  const s1 = tracer.startSpan('ok-span');
  s1.end();
  assert.equal(exported.length, 0, 'rate 0 descarta spans sanos');

  const s2 = tracer.startSpan('bad-span');
  s2.setError(new Error('boom'));
  s2.end();
  assert.equal(exported.length, 1, 'traza con error siempre se muestrea');
  assert.equal(exported[0].status, 'error');
});

test('muestreo determinista por trace-id', () => {
  const id = 'ffffffffffffffffffffffffffffffff';
  assert.equal(shouldSampleTraceId(id, 0), false);
  assert.equal(shouldSampleTraceId(id, 1), true);
  // Mismo id, misma decisión en todos los servicios:
  assert.equal(shouldSampleTraceId(id, 0.5), shouldSampleTraceId(id, 0.5));
});

test('colector: normalizeSpan calcula endMs y preserva error', () => {
  const n = normalizeSpan({
    traceId: 'ABC', spanId: 'DEF', parentSpanId: null, traceFlags: 1,
    name: 'x', service: 'api', startMs: 1000, durationMs: 50,
    status: 'error', errorMsg: 'boom', attributes: { k: 1 }, events: [],
  });
  assert.equal(n.trace_id, 'abc');
  assert.equal(n.end_ms, 1050);
  assert.equal(n.status, 'error');
  assert.equal(n.error_msg, 'boom');
  assert.equal(normalizeSpan({}), null);
});
