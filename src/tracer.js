'use strict';
/**
 * Librería cliente de trazado distribuido (W3C Trace Context).
 *
 * - Crea spans, los anida (manual o vía AsyncLocalStorage).
 * - Propaga `traceparent` por cabeceras HTTP.
 * - Muestreo head-based determinista por trace-id + override por error.
 *
 * Uso:
 *   const { Tracer } = require('../src/tracer');
 *   const tracer = new Tracer({ serviceName: 'frontend', collectorUrl: 'http://localhost:3100', sampleRate: 1.0 });
 *   const span = tracer.startSpan('GET /checkout');
 *   // ... tracer.inject(headers); fetch(url, { headers }); span.setAttribute('k', v); span.end();
 */

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const VERSION = '00';
const SAMPLED_FLAG = 0x01;

// ---------------------------------------------------------------------------
// W3C traceparent: "00-<32hex trace-id>-<16hex parent-id>-<2hex flags>"
// ---------------------------------------------------------------------------

function newTraceId() {
  // 16 bytes aleatorios; evitar el todo-ceros que la spec declara inválido.
  let id = crypto.randomBytes(16).toString('hex');
  if (/^0+$/.test(id)) id = 'f' + id.slice(1);
  return id;
}

function newSpanId() {
  let id = crypto.randomBytes(8).toString('hex');
  if (/^0+$/.test(id)) id = 'f' + id.slice(1);
  return id;
}

/** @returns {{traceId, parentId, sampled, version} | null} */
function parseTraceparent(header) {
  if (!header || typeof header !== 'string') return null;
  const parts = header.trim().split('-');
  if (parts.length < 4) return null;
  const [version, traceId, parentId, flags] = parts;
  if (version !== '00' && version !== '01') {
    // Aceptamos versiones futuras siempre que el formato base coincida.
    if (!/^[0-9a-f]{2}$/i.test(version)) return null;
  }
  if (!/^[0-9a-f]{32}$/i.test(traceId) || /^0+$/.test(traceId)) return null;
  if (!/^[0-9a-f]{16}$/i.test(parentId) || /^0+$/.test(parentId)) return null;
  if (!/^[0-9a-f]{2}$/i.test(flags)) return null;
  return {
    version,
    traceId: traceId.toLowerCase(),
    parentId: parentId.toLowerCase(),
    sampled: (parseInt(flags, 16) & SAMPLED_FLAG) === SAMPLED_FLAG,
  };
}

function formatTraceparent(traceId, spanId, sampled) {
  const flags = sampled ? '01' : '00';
  return `${VERSION}-${traceId}-${spanId}-${flags}`;
}

// ---------------------------------------------------------------------------
// Muestreo
// ---------------------------------------------------------------------------

/**
 * Muestreo determinista por trace-id: los mismos 8 primeros hex chars
 * deciden en todos los servicios (head-based consistente sin coordinación).
 */
function shouldSampleTraceId(traceId, rate) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  const head = parseInt(traceId.slice(0, 8), 16) >>> 0; // 0..2^32-1
  return head / 0xffffffff < rate;
}

// ---------------------------------------------------------------------------
// Span
// ---------------------------------------------------------------------------

class Span {
  constructor(tracer, { name, traceId, spanId, parentSpanId, sampled, attributes }) {
    this._tracer = tracer;
    this.name = name;
    this.traceId = traceId;
    this.spanId = spanId;
    this.parentSpanId = parentSpanId || null;
    this.sampled = sampled;
    this.service = tracer.serviceName;
    this.startNs = process.hrtime.bigint();
    this.startWallMs = Date.now();
    this.endNs = null;
    this.attributes = { ...(attributes || {}) };
    this.events = [];
    this.status = 'ok'; // 'ok' | 'error'
    this.errorMsg = null;
    this._ended = false;
  }

  setAttribute(k, v) {
    this.attributes[String(k)] = v;
    return this;
  }

  addEvent(name, attributes) {
    this.events.push({ name, atMs: Date.now(), attributes: attributes || {} });
    return this;
  }

  setError(err) {
    this.status = 'error';
    this.errorMsg = err instanceof Error ? err.message : String(err);
    // Regla de oro: una traza con error SIEMPRE se muestrea.
    this.sampled = true;
    return this;
  }

  setOk() {
    this.status = 'ok';
    this.errorMsg = null;
    return this;
  }

  context() {
    return { traceId: this.traceId, spanId: this.spanId, sampled: this.sampled };
  }

  traceparent() {
    return formatTraceparent(this.traceId, this.spanId, this.sampled);
  }

  /** Inyecta `traceparent` en un objeto de cabeceras (mutado y devuelto). */
  inject(headers = {}) {
    headers.traceparent = this.traceparent();
    return headers;
  }

  durationMs() {
    const end = this.endNs ?? process.hrtime.bigint();
    return Number(end - this.startNs) / 1e6;
  }

  end() {
    if (this._ended) return this;
    this._ended = true;
    this.endNs = process.hrtime.bigint();
    this._tracer._onSpanEnded(this);
    return this;
  }

  toJSON() {
    const durMs = Number((this.endNs ?? process.hrtime.bigint()) - this.startNs) / 1e6;
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      traceFlags: this.sampled ? 1 : 0,
      name: this.name,
      service: this.service,
      startMs: this.startWallMs,
      startNs: this.startNs.toString(),
      endNs: (this.endNs ?? process.hrtime.bigint()).toString(),
      durationMs: durMs,
      status: this.status,
      errorMsg: this.errorMsg,
      attributes: this.attributes,
      events: this.events,
    };
  }
}

// ---------------------------------------------------------------------------
// Tracer
// ---------------------------------------------------------------------------

class Tracer {
  /**
   * @param {object} opts
   * @param {string} opts.serviceName
   * @param {string} [opts.collectorUrl] base del colector, ej. http://localhost:3100
   * @param {number} [opts.sampleRate] 0..1 (env SAMPLE_RATE lo sobreescribe)
   * @param {number} [opts.flushIntervalMs]
   */
  constructor(opts = {}) {
    this.serviceName = opts.serviceName || 'unknown';
    this.collectorUrl = (opts.collectorUrl || process.env.COLLECTOR_URL || 'http://localhost:3100').replace(/\/$/, '');
    const envRate = process.env.SAMPLE_RATE !== undefined ? Number(process.env.SAMPLE_RATE) : undefined;
    this.sampleRate = envRate !== undefined && !Number.isNaN(envRate) ? envRate : (opts.sampleRate ?? 1.0);
    this._queue = [];
    this._flushTimer = null;
    this._als = new AsyncLocalStorage();
    this._exporter = opts.exporter; // inyección para tests
    const interval = opts.flushIntervalMs ?? 500;
    if (interval > 0 && !opts.exporter) {
      this._flushTimer = setInterval(() => this.flush().catch(() => {}), interval);
      if (this._flushTimer.unref) this._flushTimer.unref();
    }
  }

  /** Extrae contexto remoto desde cabeceras HTTP entrantes (req.headers). */
  extract(headers = {}) {
    const raw = headers.traceparent || headers.Traceparent || headers['traceparent'];
    // Node lower-casea las cabeceras, pero toleramos variantes.
    const tp = parseTraceparent(Array.isArray(raw) ? raw[0] : raw);
    if (!tp) return null;
    return { traceId: tp.traceId, parentSpanId: tp.parentId, sampled: tp.sampled, hadIncoming: true };
  }

  /**
   * Crea un span.
   * @param {string} name
   * @param {object} [opts] { parent, remoteContext, attributes, forceSample }
   */
  startSpan(name, opts = {}) {
    // Padre explícito (Span) > contexto remoto > contexto ALS actual > raíz nueva.
    let traceId = null;
    let parentSpanId = null;
    let sampled;

    if (opts.parent instanceof Span) {
      traceId = opts.parent.traceId;
      parentSpanId = opts.parent.spanId;
      sampled = opts.parent.sampled;
    } else if (opts.remoteContext) {
      traceId = opts.remoteContext.traceId;
      parentSpanId = opts.remoteContext.parentSpanId || opts.remoteContext.spanId || null;
      sampled = opts.remoteContext.sampled;
    } else {
      const current = this._als.getStore();
      if (current) {
        traceId = current.traceId;
        parentSpanId = current.spanId;
        sampled = current.sampled;
      }
    }
    if (!traceId) {
      traceId = newTraceId();
      parentSpanId = null;
      sampled = shouldSampleTraceId(traceId, this.sampleRate);
    }
    if (opts.forceSample === true) sampled = true;
    if (opts.forceSample === false && !(opts.parent || opts.remoteContext)) {
      sampled = shouldSampleTraceId(traceId, this.sampleRate);
    }

    return new Span(this, {
      name,
      traceId,
      spanId: newSpanId(),
      parentSpanId,
      sampled,
      attributes: opts.attributes,
    });
  }

  /** Ejecuta fn con el span como contexto actual (anidado automático). */
  withSpan(span, fn) {
    return this._als.run(span.context(), fn);
  }

  /** Atajo async: crea el span, lo activa durante fn, lo cierra (marca error si fn lanza). */
  async runInSpan(name, opts, fn) {
    if (typeof opts === 'function') { fn = opts; opts = {}; }
    const span = this.startSpan(name, opts);
    try {
      const out = await this.withSpan(span, () => fn(span));
      span.end();
      return out;
    } catch (err) {
      span.setError(err);
      span.end();
      throw err;
    }
  }

  /** Cabeceras salientes para propagar el span actual o uno dado. */
  injectHeaders(spanOrHeaders, maybeHeaders) {
    if (spanOrHeaders instanceof Span) return spanOrHeaders.inject(maybeHeaders || {});
    const current = this._als.getStore();
    const headers = maybeHeaders || spanOrHeaders || {};
    if (current) headers.traceparent = formatTraceparent(current.traceId, current.spanId, current.sampled);
    return headers;
  }

  currentSpanContext() {
    return this._als.getStore() || null;
  }

  _onSpanEnded(span) {
    // Muestreo: solo se exporta si sampled. Los errores fuerzan sampled=true
    // en setError(), así que las trazas con error siempre llegan al colector.
    if (!span.sampled) return;
    if (this._exporter) {
      this._exporter(span.toJSON());
      return;
    }
    this._queue.push(span.toJSON());
    if (this._queue.length >= 50) this.flush().catch(() => {});
  }

  async flush() {
    if (this._queue.length === 0) return;
    const batch = this._queue.splice(0, this._queue.length);
    try {
      const res = await fetch(this.collectorUrl + '/v1/spans', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ spans: batch }),
      });
      if (!res.ok) {
        // Reencolar una vez ante fallo transitorio (evita perder errores).
        if (this._queue.length < 500) this._queue.unshift(...batch.slice(-100));
      }
    } catch {
      if (this._queue.length < 500) this._queue.unshift(...batch.slice(-100));
    }
  }

  async close() {
    if (this._flushTimer) clearInterval(this._flushTimer);
    await this.flush();
  }
}

// Helpers para instrumentar servidores http entrantes / fetch saliente.
async function fetchWithTracing(tracer, span, url, options = {}) {
  const headers = { ...(options.headers || {}) };
  span.inject(headers);
  return fetch(url, { ...options, headers });
}

module.exports = {
  Tracer,
  Span,
  parseTraceparent,
  formatTraceparent,
  shouldSampleTraceId,
  fetchWithTracing,
  VERSION,
};
