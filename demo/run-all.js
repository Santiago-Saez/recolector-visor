'use strict';
// Arranca colector + 3 servicios, genera tráfico y muestra dónde mirar.
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const procs = [];

function start(name, script, env) {
  const p = spawn('node', [script], { env: { ...process.env, ...env }, stdio: 'inherit' });
  procs.push(p);
  return p;
}

async function waitFor(url, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('timeout esperando ' + url);
}

async function main() {
  start('colector', path.join(ROOT, 'src', 'collector.js'), { COLLECTOR_PORT: '3100' });
  await waitFor('http://localhost:3100/health');
  start('pagos', path.join(__dirname, 'service-c.js'), { PORT: '3103' });
  start('api', path.join(__dirname, 'service-b.js'), { PORT: '3102' });
  start('frontend', path.join(__dirname, 'service-a.js'), { PORT: '3101' });
  await new Promise((r) => setTimeout(r, 800));

  console.log('\n--- generando tráfico demo ---');
  const calls = [
    'http://localhost:3101/checkout',
    'http://localhost:3101/checkout',
    'http://localhost:3101/checkout?fail=db', // traza con error (siempre muestreada)
    'http://localhost:3101/checkout',
  ];
  for (const u of calls) {
    try {
      const r = await fetch(u);
      console.log(`${r.status} ${u} (traceparent: ${r.headers.get('traceparent') || '-'})`);
    } catch (e) { console.log(`ERR ${u}: ${e.message}`); }
  }
  await new Promise((r) => setTimeout(r, 1500));

  const { traces } = await (await fetch('http://localhost:3100/api/traces?limit=5')).json();
  console.log('\n--- últimas trazas ---');
  for (const t of traces) {
    console.log(`${t.hasError ? '❌' : '✔'} ${t.rootName} ${t.traceId.slice(0, 16)}… ${t.services.join('→')} ${Math.round(t.durationMs)}ms`);
  }
  console.log('\nAbre http://localhost:3100 para ver la cascada. El banner 🐌 señala al culpable.');
  console.log('Ctrl+C para parar.\n');
}

process.on('SIGINT', () => { procs.forEach((p) => p.kill()); process.exit(0); });
main().catch((e) => { console.error(e); procs.forEach((p) => p.kill()); process.exit(1); });
