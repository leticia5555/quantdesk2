// ═══════════════════════════════════════════════════════════════
// Tests de /api/fuerza-analyze ("FUERZA RELATIVA EN SEMANAS ROJAS", SOLO LECTURA).
//
//   1. Gate del CRON_SECRET y SOLO LECTURA (toda query capturada es SELECT).
//   2. Criterios pineados + cada frontera del veredicto (incluido el aviso de
//      t con signo negativo).
//   3. Semanas: partición, cortas descartadas y contadas, semana abierta,
//      ventana congelada.
//   4. Caso a mano con precios exactos: semana roja, señal/control, entrada
//      a la APERTURA de la sesión 3, costos, tenencias, exploratorio.
//   5. CERO LOOK-AHEAD: mover precios posteriores a la sesión 2 no cambia
//      quién es señal.
//   6. Velas faltantes y símbolos sin listar: se caen con su motivo.
//   7. Cadena completa contra sintéticos: fuerza plantada → GO; sin efecto →
//      NO-GO; momentum (señal = placebo) → NO-GO por (3); reversión → NO-GO
//      con aviso; pocas semanas rojas / pocas señales → INCONCLUSO.
//
// Correr con `node tests/fuerza-analyze.test.mjs`.
// ═══════════════════════════════════════════════════════════════

import { readFileSync } from 'node:fs';

let failures = 0;
function ok(cond, name, detail) {
  if (cond) console.log('  PASS', name);
  else { failures++; console.error('  FAIL', name, detail !== undefined ? '→ ' + detail : ''); }
}
function mockRes() {
  return { code: null, body: null, text: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(o) { this.body = o; return this; },
    send(s) { this.text = s; return this; },
    end() { return this; } };
}
const cerca = (a, b, tol = 1e-12) => a != null && Math.abs(a - b) < tol;

process.env.DATABASE_URL = 'postgres://u:p@ep-x-1.us-east-2.aws.neon.tech/db';
const SECRET = 's3cret-cron';
process.env.CRON_SECRET = SECRET;

const L = await import('../api/_lib/fuerza-analyze.js');
const { alineaAlCalendario } = await import('../api/_lib/pead-analyze.js');
const { default: handler } = await import('../api/fuerza-analyze.js');
const C = L.CRITERIOS_FUERZA;

// ═══════════════════ fixture sintético determinista ═══════════════════

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// Días hábiles entre dos fechas, menos feriados. 25-dic y 1-ene dan semanas
// de 4 sesiones (válidas); el huracán de 2012 da una de 3 (corta).
const FERIADOS_EXTRA = new Set(['2012-10-29', '2012-10-30']);
function calendarioHabil(desde, hasta) {
  const out = [];
  const d = new Date(desde + 'T00:00:00Z');
  const fin = new Date(hasta + 'T00:00:00Z');
  for (; d <= fin; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay();
    const f = d.toISOString().slice(0, 10);
    if (dow === 0 || dow === 6) continue;
    if (f.endsWith('-12-25') || f.endsWith('-01-01') || FERIADOS_EXTRA.has(f)) continue;
    out.push(f);
  }
  return out;
}

// Símbolos con sector real en el mapa + uno sin sector. GOOGL/META → XLC (sin
// historia suficiente). ABNB se lista tarde.
const SIMBOLOS = ['AAPL', 'MSFT', 'NVDA', 'ORCL', 'CSCO', 'INTC', 'AMZN', 'HD', 'MCD', 'NKE',
  'JPM', 'BAC', 'GS', 'WFC', 'UNH', 'JNJ', 'PFE', 'MRK', 'XOM', 'CVX',
  'CAT', 'BA', 'HON', 'WMT', 'PG', 'KO', 'GOOGL', 'META', 'ABNB', 'ZZZZ'];
const ETF_DESDE = { XLRE: '2015-10-08', XLC: '2018-06-19' };

// modo:
//   'fuerza'    → las fuertes de la semana roja suman +0.5%/día de la sesión 3
//                 al cierre; el placebo no continúa.
//   'nulo'      → nadie continúa.
//   'momentum'  → continúan IGUAL las fuertes (rojas) y las del placebo (no rojas).
//   'reversion' → las fuertes devuelven −0.5%/día.
// cadaRoja: una semana roja cada N. fuertes: 1 de cada `divFuerte` símbolos aguanta.
function fabrica({ modo = 'nulo', semilla = 7, cadaRoja = 8, divFuerte = 3, simbolos = SIMBOLOS,
  desde = '2009-06-01', hasta = '2026-12-18' } = {}) {
  const calendario = calendarioHabil(desde, hasta);
  const n = calendario.length;
  const r = rng(semilla);
  const u = (amp) => (r() - 0.5) * 2 * amp;

  // semanas del calendario: [{idx}]
  const semanas = [];
  for (let i = 0; i < n; i++) {
    const l = L.lunesDe(calendario[i]);
    const ult = semanas[semanas.length - 1];
    if (ult && ult.lunes === l) ult.idx.push(i); else semanas.push({ lunes: l, idx: [i] });
  }

  const qRo = Array.from({ length: n }, () => u(0.001));
  const qRi = Array.from({ length: n }, () => u(0.003));
  semanas.forEach((w, k) => {
    w.roja = k % cadaRoja === 3 && w.idx.length >= 4;
    if (w.roja) { qRi[w.idx[0]] -= 0.012; qRi[w.idx[1]] -= 0.012; }
  });

  const ro = {}, ri = {};
  simbolos.forEach((s, j) => {
    ro[s] = qRo.map((x) => x + u(0.001));
    ri[s] = qRi.map((x) => x + u(0.005));
    semanas.forEach((w, k) => {
      if (w.idx.length < 4) return;
      const resto = w.idx.slice(2);
      if (w.roja && (j + k) % divFuerte === 0) {
        ri[s][w.idx[0]] += 0.016; ri[s][w.idx[1]] += 0.016;
        const cont = modo === 'fuerza' || modo === 'momentum' ? 0.005 : modo === 'reversion' ? -0.005 : 0;
        for (const i of resto) ri[s][i] += cont;
      } else if (!w.roja && (j + k) % 5 === 0) {
        ri[s][w.idx[0]] += 0.012; ri[s][w.idx[1]] += 0.012;
        if (modo === 'momentum') for (const i of resto) ri[s][i] += 0.005;
      }
    });
  });

  const aSerie = (o, i, p0, desdeF = null) => {
    const fechas = [], opens = [], closes = [];
    let p = p0;
    for (let k = 0; k < n; k++) {
      const op = p * (1 + o[k]); p = op * (1 + i[k]);
      if (desdeF && calendario[k] < desdeF) continue;
      fechas.push(calendario[k]); opens.push(op); closes.push(p);
    }
    return { fechas, opens, closes };
  };
  const series = {};
  for (const s of simbolos) series[s] = aSerie(ro[s], ri[s], 50 + r() * 100, s === 'ABNB' ? '2020-12-10' : null);
  series.QQQ = aSerie(qRo, qRi, 100);
  series.SPY = aSerie(qRo.map((x) => x * 0.8), qRi.map((x) => x * 0.8 + u(0.001)), 300);
  for (const e of C.sens_sector_etfs) {
    series[e] = aSerie(qRo, qRi.map((x) => x + u(0.004)), 40 + r() * 60, ETF_DESDE[e] || null);
  }
  return { calendario, series, simbolos, semanas };
}

function alinea(fx) {
  const a = (s) => alineaAlCalendario(fx.series[s], fx.calendario);
  const seriesAlineadas = {};
  for (const s of fx.simbolos) seriesAlineadas[s] = a(s);
  const etfs = {};
  for (const e of C.sens_sector_etfs) etfs[e] = a(e);
  return { calendario: fx.calendario, seriesAlineadas, qqq: a('QQQ'), spy: a('SPY'), etfs };
}
const corrida = (fx, extra = {}) => L.corre({ ...alinea(fx), ...extra });

// ── mocks de red: Neon + Yahoo ──
let queries = [], urls = [];
function mockFetch({ simbolos, series }, { sinYahoo = [] } = {}) {
  queries = []; urls = [];
  return async (url, opts) => {
    const u = String(url);
    if (u.includes('/sql')) {
      const body = JSON.parse(opts.body);
      for (const q of body.queries || [body]) queries.push(q.query);
      return { ok: true, status: 200, json: async () => ({ fields: [{ name: 'symbol', dataTypeID: 25 }], rows: simbolos.map((s) => [s]) }) };
    }
    urls.push(u);
    const m = u.match(/\/chart\/([^?]+)/);
    const sym = m && decodeURIComponent(m[1]);
    const s = sym && !sinYahoo.includes(sym) && series[sym];
    if (!s) return { ok: false, status: 404, json: async () => null };
    return { ok: true, status: 200, json: async () => ({ chart: { result: [{
      timestamp: s.fechas.map((d) => Date.parse(d + 'T00:00:00Z') / 1000),
      indicators: { quote: [{ open: s.opens, close: s.closes }], adjclose: [{ adjclose: s.closes }] },
    }] } }) };
  };
}
const GET = (query, headers = {}) => ({ method: 'GET', query, headers });
const AUTH = { authorization: `Bearer ${SECRET}` };

const FX = { fuerza: fabrica({ modo: 'fuerza' }), nulo: fabrica({ modo: 'nulo' }) };

// ═══════════════════ 1. gate + SOLO LECTURA ═══════════════════
console.log('fuerza-analyze: gate del CRON_SECRET y SOLO LECTURA');
{
  global.fetch = mockFetch(FX.nulo);

  const sinAuth = mockRes();
  await handler(GET({}), sinAuth);
  ok(sinAuth.code === 401, 'sin secret → 401', sinAuth.code);
  ok(queries.length === 0 && urls.length === 0, 'un 401 no toca ni la DB ni Yahoo', `${queries.length}/${urls.length}`);

  const malo = mockRes();
  await handler(GET({ secret: 'otro' }), malo);
  ok(malo.code === 401, 'secret equivocado → 401', malo.code);

  const post = mockRes();
  await handler({ method: 'POST', query: {}, headers: AUTH }, post);
  ok(post.code === 405, 'POST → 405', post.code);

  const porQuery = mockRes();
  await handler(GET({ secret: SECRET, format: 'md' }), porQuery);
  ok(porQuery.code === 200 && typeof porQuery.text === 'string', '?secret=&format=md → 200 con markdown', porQuery.code);

  queries = []; urls = [];
  const res = mockRes();
  await handler(GET({}, AUTH), res);
  ok(res.code === 200, 'responde 200', res.code + ' ' + JSON.stringify(res.body).slice(0, 200));
  ok(queries.length === 1 && queries.every((q) => /^\s*select/i.test(q)), 'UNA query y es SELECT', JSON.stringify(queries));
  ok(/from pead_earnings/i.test(queries[0]), 'el universo sale de pead_earnings');
  ok(!queries.some((q) => /create table|alter table|insert into|update |delete from|truncate|cron_heartbeat/i.test(q)), 'ni DDL, ni DML, ni heartbeat');
  // 2009-01-01 00:00 UTC → 2026-12-19 00:00 UTC (hasta inclusive). NUNCA range=max:
  // Yahoo devuelve velas mensuales con max aunque se pida interval=1d.
  ok(urls.length > 0 && urls.every((u) => u.includes('interval=1d') && u.includes('period1=1230768000&period2=1797638400') && !u.includes('range=')),
    'Yahoo: velas diarias con ventana fija period1/period2, sin range=max', urls[0]);
  ok(urls.some((u) => /\/chart\/QQQ\?/.test(u)) && urls.some((u) => /\/chart\/SPY\?/.test(u)) && urls.some((u) => /\/chart\/XLK\?/.test(u)), 'baja QQQ, SPY y los ETFs de sector');
  ok(res.headers['Cache-Control'] === 'no-store', 'no-store');
  ok(res.body.criterios === C, 'el JSON publica los criterios congelados');
  ok(res.body.solo_lectura === true, 'solo_lectura: true');
  ok(!('_obs' in res.body.principal), 'sin ?obs=1 no viaja el detalle por semana');
  ok(res.body.sensibilidades.length === 9 && res.body.exploratorio.length === 1, '9 sensibilidades + 1 exploratorio', res.body.sensibilidades.length);
  ok(res.body.datos.sin_sector.join() === 'ZZZZ', 'símbolo sin sector en el mapa: reportado', res.body.datos.sin_sector.join());

  const conObs = mockRes();
  await handler(GET({ obs: '1' }, AUTH), conObs);
  ok(Array.isArray(conObs.body.principal._obs), '?obs=1 → viaja el detalle');

  const src = readFileSync(new URL('../api/fuerza-analyze.js', import.meta.url), 'utf8');
  const sinCom = src.replace(/\/\/.*$/gm, '');
  ok(!/heartbeat|ensurePeadSchema|ensureSchema|pead-db|pead-harvest|sqlBatch/.test(sinCom), 'no importa heartbeat ni el camino de escritura');
  ok(/from '\.\/_lib\/yahoo-daily\.js'/.test(src), 'reutiliza api/_lib/yahoo-daily.js');
  ok(/export const maxDuration = 300/.test(src), 'maxDuration = 300');
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  ok(vercel.functions['api/fuerza-analyze.js']?.maxDuration === 300, 'vercel.json le concede 300s');
  const lib = readFileSync(new URL('../api/_lib/fuerza-analyze.js', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
  ok(!/\bfetch\s*\(|from '\.\/db\.js'|import /.test(lib), 'el lib es puro (sin fetch, sin DB, sin imports)');

  // El reporte ABRE con la cobertura, y ?solo=cobertura no enseña resultados.
  const md = porQuery.text;
  const iCob = md.indexOf('## 1. Cobertura'), iVer = md.indexOf('VEREDICTO');
  ok(iCob > 0 && iCob < iVer, 'el markdown abre con la cobertura, antes del veredicto');
  const cob = md.slice(iCob, iVer);
  ok(/Semanas totales/.test(cob) && /Semanas rojas/.test(cob) && /Señales por semana roja/.test(cob), 'cobertura: semanas totales, rojas y señales por semana');
  ok(/Exclusiones por motivo/.test(cob) && /velas faltantes/.test(cob) && /semanas cortas/.test(cob), 'cobertura: exclusiones por motivo (velas faltantes, semanas cortas)');
  ok(/SESGO DE SUPERVIVENCIA/.test(cob), 'la cobertura declara el sesgo de supervivencia');
  ok(/\[EXPLORATORIO\] entrada al cierre de la sesión 2/.test(md), 'entrada al cierre de la sesión 2 marcada EXPLORATORIO');
  ok(/\| XLC \| 2018-06-19 \| no/.test(md) && /\| XLK \| 2009-06-01 \| sí/.test(md), 'reporta desde qué fecha existe cada ETF de sector');

  const solo = mockRes();
  await handler(GET({ solo: 'cobertura', format: 'md' }, AUTH), solo);
  ok(/Cobertura/.test(solo.text) && !/VEREDICTO/.test(solo.text), '?solo=cobertura → cobertura sin veredicto');
  const soloJ = mockRes();
  await handler(GET({ solo: 'cobertura' }, AUTH), soloJ);
  ok(soloJ.body.veredicto === null && !soloJ.body.principal.grupos && !soloJ.body.principal.cumple && soloJ.body.principal.cobertura
    && soloJ.body.sensibilidades.length === 0, '?solo=cobertura (JSON) → sin grupos, sin veredicto, sin sensibilidades');

  // Sin QQQ no hay análisis; un símbolo sin precios se reporta, no se esconde.
  global.fetch = mockFetch(FX.nulo, { sinYahoo: ['QQQ'] });
  const sinQ = mockRes();
  await handler(GET({}, AUTH), sinQ);
  ok(sinQ.code === 502, 'sin serie de QQQ → 502', sinQ.code);
  global.fetch = mockFetch(FX.nulo, { sinYahoo: ['KO'] });
  const sinKo = mockRes();
  await handler(GET({}, AUTH), sinKo);
  ok(sinKo.code === 200 && sinKo.body.datos.sin_precios.join() === 'KO' && sinKo.body.principal.cobertura.simbolos === SIMBOLOS.length - 1,
    'símbolo sin precios: reportado y fuera del análisis', JSON.stringify(sinKo.body.datos?.sin_precios));
  // Yahoo con velas MENSUALES (lo que devuelve range=max): el endpoint se niega.
  const mensual = (x) => { const k = x.fechas.map((f, i) => (i % 21 === 0 ? i : -1)).filter((i) => i >= 0);
    return { fechas: k.map((i) => x.fechas[i]), opens: k.map((i) => x.opens[i]), closes: k.map((i) => x.closes[i]) }; };
  global.fetch = mockFetch({ simbolos: FX.nulo.simbolos, series: Object.fromEntries(Object.entries(FX.nulo.series).map(([s, x]) => [s, mensual(x)])) });
  const noDiario = mockRes();
  await handler(GET({}, AUTH), noDiario);
  ok(noDiario.code === 502 && /no es diaria/.test(noDiario.body.error), 'Yahoo devuelve velas no diarias → 502, no un backtest silenciosamente roto', noDiario.code);
  ok(L.calendarioEsDiario(FX.nulo.calendario) && !L.calendarioEsDiario(mensual(FX.nulo.series.QQQ).fechas) && !L.calendarioEsDiario([]), 'calendarioEsDiario: sí con sesiones, no con velas mensuales ni vacío');
  const { parametrosRango } = await import('../api/_lib/yahoo-daily.js');
  ok(parametrosRango('5y') === 'range=5y' && parametrosRango('10y') === 'range=10y', 'yahoo-daily: los rangos de siempre no cambian');
  ok(parametrosRango({ desde: '2009-01-01', hasta: '2026-12-18' }) === 'period1=1230768000&period2=1797638400', 'yahoo-daily: ventana fija → period1/period2 con `hasta` inclusive');

  global.fetch = mockFetch({ simbolos: [], series: {} });
  const vacio = mockRes();
  await handler(GET({}, AUTH), vacio);
  ok(vacio.code === 200 && /vacío/.test(vacio.body.error) && urls.length === 0, 'pead_earnings vacío → lo dice y no baja precios');
}

// ═══════════════════ 2. CRITERIOS + fronteras del veredicto ═══════════════════
console.log('fuerza-analyze: criterios congelados y veredicto');
{
  ok(Object.isFrozen(C), 'CRITERIOS_FUERZA está congelado (Object.freeze)');
  ok(C.desde === '2010-01-01' && C.hasta === '2026-12-18' && C.benchmark === 'QQQ', 'ventana 2010-01-01 → 2026-12-18, benchmark QQQ');
  ok(C.min_sesiones_semana === 4 && C.sesion_senal === 2 && C.sesion_entrada === 3, 'semana ≥ 4 sesiones; señal al cierre de s2; entrada en s3');
  ok(C.umbral_semana_roja === -0.015 && C.umbral_senal === 0 && C.umbral_placebo === 0.015, 'roja ≤ −1.5%; señal ≥ 0%; placebo ≥ +1.5 pts');
  ok(C.costo_por_lado === 0.001, '10 bp por lado');
  ok(C.min_semanas_rojas === 30 && C.min_senales_por_semana === 5, 'muestra: ≥ 30 semanas rojas, ≥ 5 señales/semana');
  ok(C.t_solido === 2.5 && C.t_fragil === 2 && C.t_placebo === 2, 't: 2.5 (GO) / 2 (frágil) / 2 (placebo)');
  ok(C.neto_min_por_operacion === 0.003, 'neto ≥ +0.30% por operación');
  ok(JSON.stringify(C.sens_umbrales_roja) === '[-0.01,-0.02,-0.025]' && JSON.stringify(C.sens_tenencias) === '[5,10]'
    && C.sens_benchmark === 'SPY' && C.sens_ema.rapida === 8 && C.sens_ema.lenta === 21, 'sensibilidades pre-registradas');

  const base = { semanas_rojas: 60, senales_por_semana: 12, media_semanal: 0.01, t_semanal: 3, dif_placebo: 0.008, t_dif_placebo: 2.6, neto_por_operacion: 0.009 };
  const v = (o) => L.veredicto({ ...base, ...o });
  ok(v({}).veredicto === 'GO', '1+2+3+4 → GO');
  ok(v({ t_semanal: 2.5 }).veredicto === 'GO', 't = 2.5 exacto → GO');
  ok(v({ t_semanal: 2.49 }).veredicto === 'GO FRÁGIL', 't en [2, 2.5) → GO FRÁGIL');
  ok(v({ t_semanal: 2 }).veredicto === 'GO FRÁGIL', 't = 2 exacto → GO FRÁGIL');
  ok(v({ t_semanal: 1.99 }).veredicto === 'NO-GO', 't < 2 → NO-GO');
  ok(v({ t_dif_placebo: 2 }).veredicto === 'GO', 't(placebo) = 2 exacto pasa (3)');
  ok(v({ t_dif_placebo: 1.99 }).veredicto === 'NO-GO', 't(placebo) < 2 → NO-GO');
  ok(v({ dif_placebo: -0.01, t_dif_placebo: 3 }).veredicto === 'NO-GO', 'señal peor que placebo → NO-GO');
  ok(v({ neto_por_operacion: 0.0029 }).veredicto === 'NO-GO', 'neto < 0.30% → NO-GO');
  ok(v({ neto_por_operacion: 0.003 }).veredicto === 'GO', 'neto = 0.30% exacto pasa (4)');
  ok(v({ t_semanal: 2.2, neto_por_operacion: 0.001 }).veredicto === 'NO-GO', 'GO FRÁGIL también exige (4)');
  ok(v({ t_semanal: 2.2, t_dif_placebo: 1 }).veredicto === 'NO-GO', 'GO FRÁGIL también exige (3)');
  ok(v({ semanas_rojas: 29 }).veredicto === 'INCONCLUSO', '29 semanas rojas → INCONCLUSO');
  ok(v({ senales_por_semana: 4.99 }).veredicto === 'INCONCLUSO', '4.99 señales/semana → INCONCLUSO');
  ok(v({ semanas_rojas: 30, senales_por_semana: 5 }).veredicto === 'GO', '30 semanas y 5 señales/semana exactos pasan (1)');
  ok(v({ t_semanal: null }).veredicto === 'NO-GO' && v({ t_dif_placebo: null }).veredicto === 'NO-GO', 't ausente no cuenta como pase');

  const neg = v({ t_semanal: -3.1, media_semanal: -0.01 });
  ok(neg.veredicto === 'NO-GO' && neg.signo_negativo && /SIGNO NEGATIVO/.test(neg.avisos[0]), 't = −3.1 → NO-GO + aviso de signo negativo', JSON.stringify(neg));
  ok(!v({ t_semanal: 3.1, media_semanal: -0.01 }).cumple.c2_media_semanal, 't alta con media ≤ 0 no pasa (2)');
  const negP = v({ t_dif_placebo: -2.4, dif_placebo: -0.01 });
  ok(negP.veredicto === 'NO-GO' && negP.signo_negativo, 't(señal − placebo) ≤ −2 → aviso');
  ok(!v({}).signo_negativo && !v({ t_semanal: -1.5, media_semanal: -0.001 }).signo_negativo, 'sin cruce negativo no hay aviso');

  ok(cerca(L.tMedia([1, 2, 3]), 2 / Math.sqrt(1 / 3)), 't de la media');
  ok(L.tMedia([1]) === null && L.tMedia([2, 2, 2]) === null, 't ausente (n=1 o varianza 0) → null, no inventado');
  ok(Math.abs(L.tWelch([1, 2, 3], [1, 2, 3])) < 1e-12 && L.tWelch([5, 6, 7], [1, 2, 3]) > 0, 'Welch: 0 con muestras iguales, > 0 si la primera es mayor');
}

// ═══════════════════ 3. SEMANAS ═══════════════════
console.log('fuerza-analyze: semanas');
{
  ok(L.lunesDe('2026-03-04') === '2026-03-02' && L.lunesDe('2026-03-08') === '2026-03-02' && L.lunesDe('2026-03-09') === '2026-03-09', 'lunesDe: semana calendario lunes–domingo');

  // sem A completa · sem B con feriado el lunes (4) · sem C de 3 · sem D completa · sem E a medias
  const cal = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06',
    '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13',
    '2026-03-16', '2026-03-17', '2026-03-18',
    '2026-03-23', '2026-03-24', '2026-03-25', '2026-03-26', '2026-03-27',
    '2026-03-30', '2026-03-31'];
  const s = L.construyeSemanas(cal, { desde: '2026-03-01', hasta: '2026-12-18' });
  ok(s.conteo.en_ventana === 5, '5 semanas en la ventana', s.conteo.en_ventana);
  ok(s.conteo.cortas === 1 && s.cortas[0].lunes === '2026-03-16' && s.cortas[0].sesiones === 3, 'semana de 3 sesiones: descartada y contada', JSON.stringify(s.cortas));
  ok(s.conteo.abiertas === 1, 'la última semana a medias no cuenta como semana', s.conteo.abiertas);
  ok(s.conteo.sin_semana_previa === 1, 'la primera semana no tiene cierre previo', s.conteo.sin_semana_previa);
  ok(s.semanas.length === 2 && s.semanas[0].lunes === '2026-03-09' && s.semanas[0].sesiones === 4, 'semana de 4 sesiones: válida');
  ok(s.semanas[0].iPrev === 4 && s.semanas[0].idx[0] === 5, 'cierre previo = última sesión de la semana anterior');
  ok(s.semanas[1].lunes === '2026-03-23' && s.semanas[1].iPrev === 11, 'el cierre previo puede venir de una semana corta (es solo un precio de referencia)');
  ok(s.conteo.en_ventana === s.conteo.validas + s.conteo.cortas + s.conteo.abiertas + s.conteo.sin_semana_previa, 'toda semana cae en exactamente un cubo');

  // Ventana: `hasta` corta el calendario; `desde` deja pasar el cierre previo.
  const h = L.construyeSemanas(cal, { desde: '2026-03-09', hasta: '2026-03-13' });
  ok(h.sesiones_usadas === 9 && h.semanas.length === 1 && h.semanas[0].iPrev === 4, 'nada posterior a `hasta` existe; el cierre previo sí puede ser anterior a `desde`');
  const ind = L.indicesOperacion(s.semanas[1]);
  ok(ind.i2 === 13 && ind.i3 === 14 && ind.iFin === 16, 'señal en s2, entrada en s3, salida en la última sesión');
  ok(L.indicesOperacion(s.semanas[1], { tenencia: 5 }).iFin === 18 && L.indicesOperacion(s.semanas[1], { tenencia: 10 }).iFin === 23, 'tenencia N = cierre de la N-ésima sesión contando la de entrada');

  // El fixture largo: 2010-01-01 → 2026-12-18.
  const r = corrida(FX.nulo);
  const cv = r.cobertura;
  ok(cv.semanas_totales > 880 && cv.semanas_totales < 890, '~885 semanas en la ventana', cv.semanas_totales);
  ok(cv.semanas_cortas === 1 && cv.detalle_semanas_cortas[0].lunes === '2012-10-29', 'la semana de 3 sesiones de 2012 se descarta y se cuenta');
  ok(cv.semanas_abiertas === 0 && cv.semanas_sin_semana_previa === 0 && cv.ultima_sesion === '2026-12-18', 'la ventana cierra en 2026-12-18 con todas las semanas cerradas');
  ok(cv.semanas_evaluadas === cv.semanas_rojas + cv.semanas_no_rojas && cv.semanas_evaluadas === cv.semanas_validas, 'rojas + no rojas = válidas');
  ok(r._obs.every((w) => w.lunes >= '2009-12-28' && w.fecha_salida <= C.hasta && w.fecha_senal >= C.desde), 'ninguna semana fuera de la ventana');
  const plantadas = FX.nulo.semanas.filter((w) => w.roja && FX.nulo.calendario[w.idx[0]] >= C.desde).length;
  ok(cv.semanas_rojas === plantadas, 'recupera exactamente las semanas rojas plantadas', `${cv.semanas_rojas} vs ${plantadas}`);
}

// ═══════════════════ 4. caso a mano ═══════════════════
console.log('fuerza-analyze: caso a mano con precios exactos');
{
  // 3 semanas completas: previa · roja · siguiente (para la tenencia larga).
  const cal = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06',
    '2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13',
    '2026-03-16', '2026-03-17', '2026-03-18', '2026-03-19', '2026-03-20'];
  const plano = (v) => ({ opens: cal.map(() => v), closes: cal.map(() => v) });
  const qqq = plano(100), fuerte = plano(50), debil = plano(20), enCero = plano(10);
  // QQQ: cierre previo 100 → s2 98.5 (−1.5% exacto: roja). Abre s3 en 97, cierra la semana en 99.
  qqq.closes[5] = 99; qqq.opens[6] = 99; qqq.closes[6] = 98.5; qqq.opens[7] = 97; qqq.closes[7] = 97.5; qqq.opens[8] = 97.5; qqq.closes[8] = 98; qqq.opens[9] = 98; qqq.closes[9] = 99;
  for (let i = 10; i < 15; i++) { qqq.opens[i] = 99; qqq.closes[i] = 99; }
  qqq.closes[11] = 101;
  // FUERTE: +1% al cierre de s2. Abre s3 en 51 (gap), cierra la semana en 52.
  fuerte.closes[6] = 50.5; fuerte.opens[7] = 51; fuerte.closes[7] = 51; fuerte.opens[8] = 51; fuerte.closes[8] = 51; fuerte.opens[9] = 51; fuerte.closes[9] = 52;
  for (let i = 10; i < 15; i++) { fuerte.opens[i] = 52; fuerte.closes[i] = 52; }
  fuerte.closes[11] = 53;
  // DÉBIL: −0.5% al cierre de s2 → control.  EN CERO: 0.00% exacto → señal (≥ 0).
  debil.closes[6] = 19.9; debil.opens[7] = 19.9; debil.closes[7] = 19.9; debil.opens[8] = 19.9; debil.closes[8] = 19.9; debil.opens[9] = 19.9; debil.closes[9] = 19.9;
  const args = { calendario: cal, seriesAlineadas: { FUERTE: fuerte, DEBIL: debil, CERO: enCero }, qqq, spy: plano(400) };

  const r = L.corre(args);
  ok(r.cobertura.semanas_rojas === 1 && r._obs[0].lunes === '2026-03-09' && cerca(r._obs[0].ret_qqq_tramo, -0.015), 'QQQ −1.5% exacto → semana roja (≤, no <)', r._obs[0].ret_qqq_tramo);
  const w = r._obs[0];
  ok(w.senal.map((o) => o.symbol).join() === 'CERO,FUERTE', 'señal: retorno ≥ 0% en el tramo (0.00% exacto entra)', w.senal.map((o) => o.symbol).join());
  ok(w.control.map((o) => o.symbol).join() === 'DEBIL', 'control: retorno < 0% en el mismo tramo');
  ok(w.fecha_senal === '2026-03-10' && w.fecha_entrada === '2026-03-11' && w.fecha_salida === '2026-03-13', 'señal ma · entrada mi · salida vi');
  const f = w.senal.find((o) => o.symbol === 'FUERTE');
  const retQ = 99 / 97 - 1;
  ok(cerca(f.exceso, 52 / 51 - 1 - retQ), 'exceso = ret acción − ret QQQ, ambos de APERTURA s3 a cierre final', f.exceso);
  ok(cerca(f.exceso_neto, (52 * 0.999) / (51 * 1.001) - 1 - retQ), 'neto = 10 bp por lado sobre la acción', f.exceso_neto);
  ok(!cerca(f.exceso, 52 / 50.5 - 1 - (99 / 98.5 - 1), 1e-6), 'la entrada NO es el cierre de la sesión 2 (el gap no se cobra)');
  ok(cerca(r.grupos.senal.media_semanal_neta, (f.exceso_neto + w.senal[0].exceso_neto) / 2), 'la semana es UN número: el promedio de sus señales');
  ok(r.grupos.senal.t_semanal === null && r.veredicto === 'INCONCLUSO', 'una sola semana: sin t y INCONCLUSO');

  // Umbral de semana roja: con −2% esta semana deja de ser roja.
  ok(L.corre({ ...args, umbralRoja: -0.02 }).cobertura.semanas_rojas === 0, 'sensibilidad −2%: −1.5% ya no es roja');
  ok(L.corre({ ...args, umbralRoja: -0.01 }).cobertura.semanas_rojas === 1, 'sensibilidad −1%: sigue roja');

  // EXPLORATORIO: entrada al cierre de la sesión 2.
  const e = L.corre({ ...args, entradaCierreS2: true })._obs[0];
  const fe = e.senal.find((o) => o.symbol === 'FUERTE');
  ok(e.fecha_entrada === '2026-03-10' && cerca(fe.exceso, 52 / 50.5 - 1 - (99 / 98.5 - 1)), 'exploratorio: ambas patas desde el cierre de s2', fe.exceso);

  // Tenencia 5 sesiones: mi, ju, vi, lu, ma → sale al cierre del martes siguiente.
  const t5 = L.corre({ ...args, tenencia: 5 })._obs[0];
  const f5 = t5.senal.find((o) => o.symbol === 'FUERTE');
  ok(t5.fecha_salida === '2026-03-17' && cerca(f5.exceso, 53 / 51 - 1 - (101 / 97 - 1)), 'tenencia 5: apertura s3 → cierre de la 5ª sesión', `${t5.fecha_salida} ${f5.exceso}`);
  const t10 = L.corre({ ...args, tenencia: 10 });
  ok(t10.cobertura.semanas_sin_salida_en_ventana >= 1 && t10.cobertura.senales === 0, 'tenencia 10 sin sesiones suficientes: la semana se cae, no se inventa la salida');

  // Exceso vs SPY (plano): la semana roja se sigue definiendo con QQQ.
  const s = L.corre({ ...args, benchmark: 'SPY' });
  ok(s.cobertura.semanas_rojas === 1 && cerca(s._obs[0].senal.find((o) => o.symbol === 'FUERTE').exceso, 52 / 51 - 1), 'vs SPY: roja por QQQ, exceso contra SPY');
  ok(L.corre({ ...args, spy: null, benchmark: 'SPY' }).cobertura.semanas_sin_benchmark === 2, 'sin serie de SPY: semanas sin benchmark, contadas');

  // Placebo: semana NO roja, exceso ≥ +1.5 pts en sesiones 1–2.
  const q2 = plano(100), a = plano(100), b = plano(100);
  q2.closes[6] = 99;            // −1%: no roja
  a.closes[6] = 100.6;          // exceso +1.6 pts → placebo
  b.closes[6] = 100.4;          // +1.4 pts → nada
  const p = L.corre({ calendario: cal, seriesAlineadas: { A: a, B: b }, qqq: q2 });
  const wp = p._obs[0];
  ok(!wp.roja && wp.placebo.map((o) => o.symbol).join() === 'A' && !wp.senal.length && !wp.control.length, 'placebo: solo en semanas no rojas y con exceso ≥ +1.5 pts', JSON.stringify(wp.placebo));

  // EMA 8 > EMA 21.
  const sube = Array.from({ length: 100 }, (_, i) => 100 + i), baja = sube.slice().reverse();
  const e8 = L.ema(sube, 8, 63), e21 = L.ema(sube, 21, 63);
  ok(e8[61] === null && e8[62] != null, 'EMA: null hasta juntar 63 cierres');
  ok(e8[99] > e21[99] && L.ema(baja, 8, 63)[99] < L.ema(baja, 21, 63)[99], 'EMA 8 > EMA 21 en tendencia alcista, < en bajista');
  const conHueco = sube.slice(); conHueco[50] = null;
  ok(L.ema(conHueco, 8, 63)[62] === null && L.ema(conHueco, 8, 63)[63] != null, 'EMA: un hueco no cuenta como cierre');
}

// ═══════════════════ 5. CERO LOOK-AHEAD ═══════════════════
console.log('fuerza-analyze: cero look-ahead');
{
  const fx = FX.fuerza;
  const a = alinea(fx);
  const r0 = L.corre(a);
  const roja = r0._obs.filter((w) => w.roja && w.senal.length && w.control.length)[40];
  const i2 = fx.calendario.indexOf(roja.fecha_senal);
  // Sacude TODO lo posterior al cierre de la sesión 2 (acciones, QQQ, ETFs).
  const g = rng(99);
  const sacude = (s) => {
    const o = s.opens.slice(), c = s.closes.slice();
    for (let i = i2 + 1; i < o.length; i++) { if (o[i] != null) { const k = 0.7 + g() * 0.6; o[i] *= k; c[i] *= k * (0.95 + g() * 0.1); } }
    return { opens: o, closes: c };
  };
  const b = { calendario: a.calendario, seriesAlineadas: {}, qqq: sacude(a.qqq), spy: sacude(a.spy), etfs: {} };
  for (const s of Object.keys(a.seriesAlineadas)) b.seriesAlineadas[s] = sacude(a.seriesAlineadas[s]);
  for (const e of Object.keys(a.etfs)) b.etfs[e] = sacude(a.etfs[e]);
  const firma = (r, hasta) => JSON.stringify(r._obs.filter((w) => w.lunes <= hasta)
    .map((w) => [w.lunes, w.roja, w.senal.map((o) => o.symbol), w.control.map((o) => o.symbol), w.placebo.map((o) => o.symbol)]));
  for (const [nombre, extra] of [['principal', {}], ['filtro EMA', { filtroEma: true }], ['filtro sector', { filtroSector: 'rojo' }], ['exploratorio', { entradaCierreS2: true }]]) {
    const x = L.corre({ ...a, ...extra }), y = L.corre({ ...b, ...extra });
    ok(firma(x, roja.lunes) === firma(y, roja.lunes), `${nombre}: mover precios posteriores a la sesión 2 no cambia quién es señal/control/placebo`);
  }
  const r1 = L.corre(b);
  const w1 = r1._obs.find((w) => w.lunes === roja.lunes);
  ok(w1.senal[0].exceso !== roja.senal[0].exceso, 'pero sí cambia el retorno medido (la sacudida es real)');
  ok(r0._obs.every((w) => w.fecha_senal < w.fecha_entrada && w.fecha_entrada <= w.fecha_salida), 'señal < entrada ≤ salida en toda semana');
}

// ═══════════════════ 6. velas faltantes / sin listar ═══════════════════
console.log('fuerza-analyze: velas faltantes y símbolos sin listar');
{
  const fx = FX.nulo;
  const a = alinea(fx);
  const r0 = L.corre(a);
  const x0 = r0.cobertura.exclusiones;
  ok(x0.velas_faltantes === 0, 'fixture limpio: cero velas faltantes', JSON.stringify(x0));
  const semanasAntesAbnb = r0._obs.filter((w) => fx.calendario[fx.calendario.indexOf(w.fecha_senal) - 2] < '2020-12-10' || w.lunes < '2020-12-14').length;
  ok(x0.sin_listar > 500 && x0.sin_listar <= semanasAntesAbnb, 'ABNB antes de listarse: `sin_listar`, no "vela faltante"', `${x0.sin_listar} / ${semanasAntesAbnb}`);
  ok(!r0._obs.some((w) => w.lunes < '2020-12-14' && [...w.senal, ...w.control, ...w.placebo].some((o) => o.symbol === 'ABNB')), 'ABNB no opera antes de tener cierre previo');
  ok(r0.cobertura.pares_evaluados === r0.cobertura.semanas_evaluadas * SIMBOLOS.length, 'pares evaluados = semanas × símbolos');

  // Un hueco en cada una de las cuatro velas de una semana roja → cada motivo.
  const roja = r0._obs.find((w) => w.roja && w.lunes > '2015-01-01' && w.senal.some((o) => o.symbol === 'AAPL'));
  const k = r0._obs.indexOf(roja);
  const i2 = fx.calendario.indexOf(roja.fecha_senal), i3 = fx.calendario.indexOf(roja.fecha_entrada), iF = fx.calendario.indexOf(roja.fecha_salida);
  const iPrev = i2 - 2;
  const conHueco = (i, campo) => {
    const s = { opens: a.seriesAlineadas.AAPL.opens.slice(), closes: a.seriesAlineadas.AAPL.closes.slice() };
    if (campo === 'ambos') { s.opens[i] = null; s.closes[i] = null; } else s[campo][i] = null;
    return L.corre({ ...a, seriesAlineadas: { ...a.seriesAlineadas, AAPL: s } });
  };
  for (const [i, campo, motivo] of [[iPrev, 'ambos', 'sin_vela_cierre_previo'], [i2, 'ambos', 'sin_vela_sesion_2'], [i3, 'opens', 'sin_vela_entrada'], [iF, 'ambos', 'sin_vela_salida']]) {
    const r = conHueco(i, campo);
    const fuera = !r._obs[k].senal.some((o) => o.symbol === 'AAPL') && !r._obs[k].control.some((o) => o.symbol === 'AAPL');
    ok(fuera && r.cobertura.exclusiones[motivo] >= 1 && r.cobertura.exclusiones.velas_faltantes >= 1, `hueco → ${motivo}: el par se cae y se cuenta, no se rellena`, JSON.stringify(r.cobertura.exclusiones));
    ok(r._obs[k].senal.length === roja.senal.length - 1, `${motivo}: las demás señales de la semana siguen`);
  }
}

// ═══════════════════ 7. cadena completa contra sintéticos ═══════════════════
console.log('fuerza-analyze: sintéticos (fuerza / nulo / momentum / reversión / muestra corta)');
{
  const fuerza = corrida(FX.fuerza);
  ok(fuerza.cumple.c1_muestra, 'el fixture pasa la muestra', `${fuerza.cobertura.semanas_rojas} rojas · ${fuerza.cobertura.senales_por_semana_roja}`);
  ok(fuerza.veredicto === 'GO' && !fuerza.signo_negativo, 'fuerza plantada → GO', `${fuerza.veredicto} ${JSON.stringify(fuerza.cumple)}`);
  ok(Math.abs(fuerza.grupos.senal.media_semanal_bruta - 0.0149) < 0.002, 'la media semanal bruta recupera el ~+1.5% plantado (3 sesiones × 0.5%)', fuerza.grupos.senal.media_semanal_bruta);
  ok(cerca(fuerza.grupos.senal.media_bruta_por_operacion - fuerza.grupos.senal.media_neta_por_operacion, 0.002, 2e-4), 'neto ≈ bruto − 20 bp (10 bp por lado)');
  ok(Math.abs(fuerza.grupos.placebo.media_semanal_bruta) < 0.001, 'placebo ≈ 0 cuando no hay momentum', fuerza.grupos.placebo.media_semanal_bruta);
  ok(fuerza.grupos.senal.semanas === fuerza.cobertura.semanas_rojas_con_senal && fuerza.grupos.senal.semanas <= fuerza.cobertura.semanas_rojas, 'la t se calcula sobre semanas, no sobre operaciones');
  ok(fuerza.diferencias.senal_menos_control.t > 2.5 && fuerza.diferencias.senal_menos_control.semanas > 30, 'señal − control (pareada por semana) ve la fuerza plantada');

  const nulo = corrida(FX.nulo);
  ok(nulo.veredicto === 'NO-GO' && !nulo.cumple.c2_media_semanal && !nulo.cumple.c4_neto, 'sin efecto → NO-GO', `${nulo.veredicto} ${JSON.stringify(nulo.cumple)}`);
  ok(Math.abs(nulo.grupos.senal.media_semanal_bruta) < 0.001, 'sin efecto: exceso bruto ≈ 0', nulo.grupos.senal.media_semanal_bruta);

  const mom = corrida(fabrica({ modo: 'momentum' }));
  ok(mom.veredicto === 'NO-GO', 'momentum (señal = placebo) → NO-GO', `${mom.veredicto} ${JSON.stringify(mom.cumple)}`);
  ok(mom.cumple.c2_media_semanal && mom.cumple.c4_neto && !mom.cumple.c3_vs_placebo, 'momentum: pasa (2) y (4), muere en (3)', JSON.stringify(mom.cumple) + ' ' + JSON.stringify(mom.diferencias.senal_menos_placebo));
  ok(mom.grupos.placebo.media_semanal_neta > 0.008, 'el placebo SÍ ve el momentum', mom.grupos.placebo.media_semanal_neta);

  const rev = corrida(fabrica({ modo: 'reversion' }));
  ok(rev.veredicto === 'NO-GO' && rev.signo_negativo && rev.grupos.senal.t_semanal < -2.5, 'reversión → NO-GO y AVISA que la t cruzó con signo negativo', `${rev.veredicto} t=${rev.grupos.senal.t_semanal}`);

  const pocasRojas = corrida(fabrica({ modo: 'fuerza', cadaRoja: 40 }));
  ok(pocasRojas.cobertura.semanas_rojas < 30 && pocasRojas.veredicto === 'INCONCLUSO', 'menos de 30 semanas rojas → INCONCLUSO aunque haya fuerza', `${pocasRojas.cobertura.semanas_rojas} ${pocasRojas.veredicto}`);
  const pocasSenales = corrida(fabrica({ modo: 'fuerza', divFuerte: 15 }));
  ok(pocasSenales.cobertura.senales_por_semana_roja < 5 && pocasSenales.veredicto === 'INCONCLUSO', 'menos de 5 señales por semana → INCONCLUSO aunque haya fuerza', `${pocasSenales.cobertura.senales_por_semana_roja} ${pocasSenales.veredicto}`);

  // Sensibilidades: corren, mueven la muestra como deben y no tocan el veredicto principal.
  const a = alinea(FX.fuerza);
  const n = (extra) => L.corre({ ...a, ...extra }).cobertura;
  ok(n({ umbralRoja: -0.01 }).semanas_rojas >= fuerza.cobertura.semanas_rojas && n({ umbralRoja: -0.025 }).semanas_rojas < fuerza.cobertura.semanas_rojas, 'umbral más laxo → más semanas rojas; más duro → menos');
  const ema = L.corre({ ...a, filtroEma: true });
  ok(ema.cobertura.senales > 0 && ema.cobertura.senales < fuerza.cobertura.senales && ema.cobertura.excluidas_por_filtro.ema_no_alcista > 0, 'filtro EMA: recorta señales y cuenta las excluidas');
  const sr = L.corre({ ...a, filtroSector: 'rojo' }), sv = L.corre({ ...a, filtroSector: 'verde' });
  ok(sr.cobertura.senales > 0 && sr.cobertura.senales + sv.cobertura.senales < fuerza.cobertura.senales, 'filtro de sector: rojo + verde < total (hay acciones sin ETF elegible)');
  ok(sr.cobertura.excluidas_por_filtro.sector_sin_mapa > 0 && sr.cobertura.excluidas_por_filtro.sector_etf_sin_historia > 0, 'sector: sin mapa y ETF sin historia suficiente se cuentan');
  ok(!sr._obs.some((w) => [...w.senal, ...w.control, ...w.placebo].some((o) => ['GOOGL', 'META', 'ZZZZ'].includes(o.symbol))), 'XLC (2018) no tiene historia suficiente: sus acciones quedan fuera del filtro en TODA la ventana');
  ok(sr.sector_etfs.XLK.historia_suficiente && sr.sector_etfs.XLK.existe_desde === '2009-06-01'
    && !sr.sector_etfs.XLC.historia_suficiente && sr.sector_etfs.XLC.existe_desde === '2018-06-19'
    && !sr.sector_etfs.XLRE.historia_suficiente && sr.sector_etfs.XLRE.existe_desde === '2015-10-08', 'reporta desde qué fecha existe cada ETF y si alcanza');
  ok(L.corre({ ...a, etfs: {} }).sector_etfs.XLK.existe_desde === null, 'ETF sin datos: se dice, no se inventa fecha');
  const spy = L.corre({ ...a, benchmark: 'SPY' });
  ok(spy.cobertura.semanas_rojas === fuerza.cobertura.semanas_rojas && spy.cobertura.senales === fuerza.cobertura.senales && spy.especificacion.benchmark_medida === 'SPY', 'vs SPY: misma muestra, otra vara');
  const t10 = L.corre({ ...a, tenencia: 10 });
  ok(t10.cobertura.semanas_sin_salida_en_ventana >= 1 && t10._obs.every((w) => w.fecha_salida <= C.hasta), 'tenencia 10: ninguna salida después de 2026-12-18');

  // Sector: todo símbolo del mapa tiene un solo ETF y el ETF está en la lista.
  const todos = Object.values(L.SECTOR_ETF).flat();
  ok(new Set(todos).size === todos.length && Object.keys(L.SECTOR_ETF).every((e) => C.sens_sector_etfs.includes(e)), 'mapa de sectores: sin duplicados y con ETFs de la lista');
  const { V0_UNIVERSE } = await import('../api/_lib/pead-universe.js');
  ok(V0_UNIVERSE.every((s) => L.SECTOR_DE[s]), 'todo el universo v0 del PEAD tiene sector', V0_UNIVERSE.filter((s) => !L.SECTOR_DE[s]).join());

  // Endpoint de punta a punta.
  global.fetch = mockFetch(FX.fuerza);
  const res = mockRes();
  await handler(GET({ format: 'md' }, AUTH), res);
  ok(res.code === 200 && /VEREDICTO: GO\n/.test(res.text), 'endpoint end-to-end con fuerza plantada → GO', res.text && res.text.slice(0, 300));
  const resJ = mockRes();
  await handler(GET({}, AUTH), resJ);
  ok(resJ.body.veredicto === 'GO' && resJ.body.principal.veredicto === fuerza.veredicto
    && resJ.body.principal.cobertura.senales === fuerza.cobertura.senales, 'el endpoint reproduce la corrida directa del lib');
  global.fetch = mockFetch(fabrica({ modo: 'reversion' }));
  const resR = mockRes();
  await handler(GET({ format: 'md' }, AUTH), resR);
  ok(/VEREDICTO: NO-GO/.test(resR.text) && /AVISO:.*SIGNO NEGATIVO/.test(resR.text), 'el markdown avisa cuando la t cruza con signo negativo');
}

console.log(failures ? `\n${failures} FALLARON` : '\nTodo en verde.');
process.exit(failures ? 1 : 0);
