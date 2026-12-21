// ═══════════════════════════════════════════════════════════════════
// /api/fuerza-analyze — "FUERZA RELATIVA EN SEMANAS ROJAS", backtest
// pre-registrado, SOLO LECTURA. Espejo de /api/fuga-analyze.
//
// En una semana en que el QQQ cae ≥ 1.5% en sus dos primeras sesiones, ¿las
// acciones que no cayeron le ganan al QQQ de la apertura de la sesión 3 al
// cierre de la semana? Los umbrales están CONGELADOS en _lib/fuerza-analyze.js
// (CRITERIOS_FUERZA) — se fijaron antes de correr y no se mueven. Ver
// docs/fuerza-backtest-scope.md.
//
//   GET /api/fuerza-analyze                  → JSON completo
//   GET /api/fuerza-analyze?format=md        → resumen en español
//   GET /api/fuerza-analyze?solo=cobertura   → SOLO la cobertura (paso 1:
//                                              revisarla antes de leer resultados)
//   GET /api/fuerza-analyze?obs=1            → incluye el detalle semana a semana
//
// La ventana (2010-01-01 → 2026-12-18) NO es parámetro: está congelada.
//
// ── SOLO LECTURA ───────────────────────────────────────────────────
// Un SELECT sobre pead_earnings (solo para el universo de símbolos). Ni
// ensurePeadSchema() ni heartbeat. Precios en vivo de Yahoo
// (_lib/yahoo-daily.js), no se guardan. tests/fuerza-analyze.test.mjs
// intercepta toda query y falla si alguna no es SELECT.
//
// ── Gate ───────────────────────────────────────────────────────────
// Igual que /api/fuga-analyze: con CRON_SECRET puesta, sin el secret (header
// `Authorization: Bearer ...` o `?secret=`) → 401. Respuesta `no-store`.
//
// ENV VARS: DATABASE_URL · CRON_SECRET (opcional)
// ═══════════════════════════════════════════════════════════════════

import { sql } from './_lib/db.js';
import { recortaVelasIncompletas, alineaAlCalendario } from './_lib/pead-analyze.js';
import { CRITERIOS_FUERZA, SECTOR_DE, corre, calendarioEsDiario, renderResumenMarkdown } from './_lib/fuerza-analyze.js';
import { bajaSeries } from './_lib/yahoo-daily.js';

// ~100 símbolos + QQQ + SPY + 11 ETFs de sector, historia completa, y
// principal + 9 sensibilidades + 1 exploratorio.
export const maxDuration = 300;

// Ventana FIJA (period1/period2), no `range`: '10y' no llega a 2010 y con
// 'max' Yahoo devuelve velas mensuales aunque se pida interval=1d. Lo
// anterior a la ventana solo sirve de calentamiento (cierre de la semana
// previa, EMAs).
const CALENTAMIENTO_DESDE = '2009-01-01';   /* date-lint-ok: un año antes de la ventana congelada */
const RANGO_YAHOO = { desde: CALENTAMIENTO_DESDE, hasta: CRITERIOS_FUERZA.hasta };

function desdeFecha(serie, desde) {
  let i = 0;
  while (i < serie.fechas.length && serie.fechas[i] < desde) i++;
  return { fechas: serie.fechas.slice(i), opens: serie.opens.slice(i), closes: serie.closes.slice(i) };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método no soportado.' });

  const q = req.query || {};
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const porHeader = (req.headers && req.headers.authorization) === `Bearer ${secret}`;
    const porQuery = String(q.secret || '') === secret;
    if (!porHeader && !porQuery) return res.status(401).json({ error: 'No autorizado.' });
  }

  const format = String(q.format || 'json').toLowerCase();
  const soloCobertura = String(q.solo || '') === 'cobertura';
  const conObs = String(q.obs || '') === '1';
  const C = CRITERIOS_FUERZA;

  try {
    // ── 1. Universo desde Neon. UN SOLO SELECT. ──
    const filas = await sql('select distinct symbol from pead_earnings order by symbol asc', []);
    const simbolos = filas.map((f) => f.symbol).filter((s) => s && s !== C.benchmark && s !== C.sens_benchmark);
    if (!simbolos.length) {
      return res.status(200).json({ error: 'pead_earnings vacío — corre primero la cosecha del PEAD.', solo_lectura: true });
    }

    // ── 2. Precios: Yahoo en vivo. Calendario canónico = QQQ. ──
    const crudas = await bajaSeries([...new Set([C.benchmark, C.sens_benchmark, ...C.sens_sector_etfs, ...simbolos])], RANGO_YAHOO);
    const prepara = (s) => (crudas[s] ? desdeFecha(recortaVelasIncompletas(crudas[s]), CALENTAMIENTO_DESDE) : null);
    const qqqCruda = prepara(C.benchmark);
    if (!qqqCruda || !qqqCruda.fechas.length) {
      return res.status(502).json({ error: `Sin serie de ${C.benchmark}: no hay benchmark, no hay análisis.` });
    }
    const calendario = qqqCruda.fechas;
    // Si Yahoo devolviera otra granularidad (le pasa con range=max), todo lo
    // de abajo correría sin error sobre "semanas" de una vela. Mejor morir aquí.
    if (!calendarioEsDiario(calendario)) {
      return res.status(502).json({ error: `La serie de ${C.benchmark} no es diaria (${calendario.length} velas entre ${calendario[0]} y ${calendario[calendario.length - 1]}): no se analiza.` });
    }
    const alinea = (s) => { const p = prepara(s); return p ? alineaAlCalendario(p, calendario) : null; };
    const qqq = alineaAlCalendario(qqqCruda, calendario);
    const spy = alinea(C.sens_benchmark);
    const etfs = {};
    for (const e of C.sens_sector_etfs) { const a = alinea(e); if (a) etfs[e] = a; }
    const seriesAlineadas = {};
    const sinPrecios = [];
    for (const s of simbolos) {
      const a = alinea(s);
      if (a) seriesAlineadas[s] = a; else sinPrecios.push(s);
    }

    const base = { calendario, seriesAlineadas, qqq, spy, etfs, criterios: C };

    // ── 3. ESPECIFICACIÓN PRINCIPAL (la única que decide) ──
    const principal = corre(base);

    const salida = {
      pregunta: '¿Las acciones que no caen cuando el QQQ abre la semana ≤ −1.5% le ganan al QQQ de la apertura de la sesión 3 al cierre de la semana?',
      generado_en: new Date().toISOString(),
      solo_lectura: true,
      solo_cobertura: soloCobertura,
      criterios: C,
      datos: {
        simbolos_universo: simbolos.length,
        simbolos_con_precios: Object.keys(seriesAlineadas).length,
        sin_precios: sinPrecios,
        sin_sector: simbolos.filter((s) => !SECTOR_DE[s]),
        sin_etf: C.sens_sector_etfs.filter((e) => !etfs[e]),
        sin_spy: !spy,
        calendario: { sesiones: calendario.length, desde: calendario[0], hasta: calendario[calendario.length - 1] },
      },
      principal,
      veredicto: soloCobertura ? null : principal.veredicto,
      sensibilidades: [],
      exploratorio: [],
    };

    if (!soloCobertura) {
      // ── 4. Sensibilidades pre-registradas: se reportan, NO deciden ──
      salida.sensibilidades = [
        ...C.sens_umbrales_roja.map((u) => ({ nombre: `Semana roja ≤ ${u * 100}%`, resultado: corre({ ...base, umbralRoja: u }) })),
        ...C.sens_tenencias.map((t) => ({
          nombre: `Tenencia ${t} sesiones desde la entrada`,
          nota: 'Las tenencias se solapan entre semanas rojas consecutivas: la t semanal está inflada.',
          resultado: corre({ ...base, tenencia: t }),
        })),
        {
          nombre: `Exceso vs ${C.sens_benchmark}`,
          nota: `Semana roja, señal y placebo se siguen definiendo con ${C.benchmark}; solo cambia contra qué se mide el exceso.`,
          resultado: corre({ ...base, benchmark: C.sens_benchmark }),
        },
        {
          nombre: `Filtro EMA ${C.sens_ema.rapida} > EMA ${C.sens_ema.lenta} al cierre de la sesión 2`,
          nota: 'El filtro se aplica igual a señal, control y placebo.',
          resultado: corre({ ...base, filtroEma: true }),
        },
        {
          nombre: 'Filtro de sector: ETF del sector en ROJO en el tramo de señal (fuerza propia)',
          nota: 'La acción aguanta aunque su sector cae. Solo ETFs con historia suficiente; se aplica igual a los tres grupos.',
          resultado: corre({ ...base, filtroSector: 'rojo' }),
        },
        {
          nombre: 'Filtro de sector: ETF del sector en VERDE en el tramo de señal (fuerza del sector)',
          nota: 'El complemento: la acción aguanta porque su sector aguanta.',
          resultado: corre({ ...base, filtroSector: 'verde' }),
        },
      ];
      // ── 5. EXPLORATORIO etiquetado ──
      salida.exploratorio = [{
        nombre: 'entrada al cierre de la sesión 2',
        por_que: 'opera al mismo precio que define la señal: no es ejecutable tal cual (habría que decidir antes del cierre). Se muestra para medir cuánto se pierde en el overnight hacia la apertura de la sesión 3.',
        resultado: corre({ ...base, entradaCierreS2: true }),
      }];
    }

    // El detalle por semana solo con ?obs=1 (engorda la respuesta).
    for (const r of [principal, ...salida.sensibilidades.map((x) => x.resultado), ...salida.exploratorio.map((x) => x.resultado)]) {
      if (!conObs) delete r._obs;
    }
    if (soloCobertura) {
      for (const k of ['grupos', 'diferencias', 'cumple', 'veredicto', 'avisos', 'signo_negativo']) delete principal[k];
    }

    res.setHeader('Cache-Control', 'no-store');
    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(renderResumenMarkdown(salida));
    }
    return res.status(200).json(salida);
  } catch (err) {
    return res.status(500).json({ error: 'fuerza-analyze: ' + ((err && err.message) || 'unknown') });
  }
}
