# Trazado distribuido de extremo a extremo

Librería cliente (spans anidados + `traceparent` W3C) → colector HTTP con SQLite → UI con cascada.

```bash
npm test          # 7 tests
npm run demo      # colector :3100 + frontend :3101 → api :3102 → pagos :3103, con tráfico
# o por piezas:
npm run start:collector
npm run start:c & npm run start:b & npm run start:a
curl localhost:3101/checkout
curl "localhost:3101/checkout?fail=db"   # traza con error
open http://localhost:3100               # cascada
```

## Cómo funciona

**Librería (`src/tracer.js`, sin dependencias).** `Tracer.startSpan()` crea spans con
`traceId/spanId`; `withSpan/runInSpan` los anida vía `AsyncLocalStorage`. `span.inject(headers)`
escribe `traceparent: 00-<trace-id>-<span-id>-<flags>`; el servicio siguiente lo lee con
`tracer.extract(req.headers)` y crea su hijo con el mismo `trace-id`. Cada span guarda
servicio, tiempos `hrtime`, atributos, eventos y estado `ok/error`.

**Muestreo (`SAMPLE_RATE=0..1`, por servicio).** Decisión head-based determinista:
`hash(trace-id) < rate`, así todos los servicios acuerdan sin coordinarse. Excepción:
`span.setError()` fuerza `sampled=true`, de modo que **toda traza con error llega al
colector aunque el muestreo sea 0**. Ver `tests/tracing.test.js`.

**Colector (`src/collector.js`, `node:sqlite`).**
`POST /v1/spans` guarda el lote en transacción; `GET /api/traces` agrega por traza
(duración, servicios, nº errores); `GET /api/traces/:id` devuelve sus spans.
Esquema: `spans(trace_id, span_id PK, parent_span_id, name, service, start_ms, end_ms,
duration_ms, status, error_msg, attributes JSON, events JSON)`.

**UI (`public/index.html`).** Lista de trazas + cascada: barra por span posicionada sobre
la duración total, con servicio, duración, atributos/eventos y errores al hacer clic.
El **culpable** (mayor *tiempo propio* = duración − hijos) se marca con banner `🐌`,
fila rosa y badge `CULPABLE`: en el demo siempre es `pagos · POST pagos.charge` (~800 ms
frente a ~40 ms del resto).

## Demo: quién es el lento

```
cliente → frontend :3101 (raíz, ~15ms)
            → api :3102      (~50ms + llamada)
              → pagos :3103  (~800ms ← CULPABLE, o 500 DbTimeout con ?fail=db)
```

`demo/run-all.js` levanta todo y dispara 4 llamadas (una con error). El botón
*Generar tráfico demo* de la UI hace lo mismo. Prueba el muestreo con
`SAMPLE_RATE=0`: solo verás las trazas `?fail=db` — las sanas se descartan en origen.
