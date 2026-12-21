// ═══════════════════════════════════════════════════════════════════
// api/_lib/fuerza-analyze.js — "FUERZA RELATIVA EN SEMANAS ROJAS"
// (séptimo backtest pre-registrado de la serie)
//
// Pregunta (docs/fuerza-backtest-scope.md): en una semana en que el QQQ abre
// rojo (≤ −1.5% a las dos sesiones), ¿las acciones que NO cayeron le ganan al
// QQQ el resto de la semana? Nula: aguantar dos días no predice nada; lo que
// haya es beta baja, momentum de dos días o ruido.
//
// Lógica PURA (cero I/O, cero imports): recibe el calendario (el del QQQ),
// las series diarias ajustadas ya alineadas a ese calendario, y devuelve el
// veredicto contra CRITERIOS_FUERZA, congelados ANTES de correr. El endpoint
// /api/fuerza-analyze solo hace de plomería.
//
// ── La única especificación principal ──────────────────────────────
//   Semana       = sesiones de una misma semana calendario (lunes a viernes),
//                  o sea: las que van entre el cierre de la última sesión de
//                  una semana y el cierre de la última de la siguiente.
//                  Menos de 4 sesiones → se descarta y se cuenta.
//   Tramo señal  = cierre de la semana anterior → cierre de la sesión 2.
//   Semana roja  = ret(QQQ, tramo señal) ≤ −1.5 %.
//   SEÑAL        = semana roja y ret(acción, tramo señal) ≥ 0 %.
//   CONTROL      = semana roja y ret(acción, tramo señal) < 0 %.
//   PLACEBO      = semana NO roja y ret(acción) − ret(QQQ) ≥ +1.5 puntos en el
//                  tramo señal (sesiones 1–2).
//   Entrada      = APERTURA de la sesión 3.  Salida = CIERRE de la última
//                  sesión de la semana. Igual para los tres grupos.
//   Medida       = ret(acción) − ret(QQQ), ambos de apertura s3 a cierre final.
//   Costos       = 10 bp por lado sobre la pata larga (la acción).
//
// ── Cero look-ahead ────────────────────────────────────────────────
// Todo lo que decide (semana roja, grupo, EMA, sector) usa cierres ≤ sesión 2.
// La entrada es la apertura de la sesión 3: el primer precio operable después
// de conocer la señal. La variante "entrar al cierre de la sesión 2" usa para
// operar el mismo precio que define la señal — por eso va como EXPLORATORIO.
//
// ── Unidad estadística: la SEMANA ──────────────────────────────────
// Todas las señales de una semana se promedian en UN número; la t se calcula
// sobre la serie semanal. Cien señales de la misma semana roja son una sola
// apuesta al mismo rebote, no cien observaciones.
//
// ── Velas faltantes ────────────────────────────────────────────────
// No se rellenan. Un par (símbolo, semana) necesita cuatro precios: cierre de
// la semana anterior, cierre de s2, entrada y salida. Si falta alguno el par
// se cae con su motivo — distinguiendo `sin_listar` (el símbolo aún no cotiza
// o ya dejó de hacerlo) de un hueco real — y la cobertura lo cuenta.
// ═══════════════════════════════════════════════════════════════════

// ─────────────────── CRITERIOS (congelados) ───────────────────
// Un solo objeto. Mover una portería se ve en el diff y rompe el test que los
// pinea (tests/fuerza-analyze.test.mjs). NO SE CAMBIAN después de ver datos.
const CRITERIOS_FUERZA = Object.freeze({
  // Ventana y benchmark
  desde: '2010-01-01',             /* date-lint-ok: ventana congelada del pre-registro, no un reloj */
  hasta: '2026-12-18',             /* date-lint-ok: ídem — si se moviera con el tiempo dejaría de ser pre-registrada */
  benchmark: 'QQQ',
  // Semana
  min_sesiones_semana: 4,          // < 4 sesiones → descartada y contada
  sesion_senal: 2,                 // la señal se mide al cierre de la sesión 2
  sesion_entrada: 3,               // entrada: apertura de la sesión 3
  // Especificación
  umbral_semana_roja: -0.015,      // ret QQQ (cierre previo → cierre s2) ≤ −1.5 %
  umbral_senal: 0,                 // ret acción en el mismo tramo ≥ 0 %
  umbral_placebo: 0.015,           // semanas NO rojas: exceso vs QQQ ≥ +1.5 pts
  costo_por_lado: 0.0010,          // 10 bp por lado
  // Veredicto (solo caso base)
  //   (1) muestra: ≥ 30 semanas rojas y ≥ 5 señales promedio por semana roja.
  //       Si no → INCONCLUSO.
  //   (2) media semanal del exceso neto > 0 con t ≥ 2.5
  //   (3) señal − placebo > 0 con t ≥ 2
  //   (4) exceso neto ≥ +0.30 % por operación
  // GO = 1+2+3+4 · GO FRÁGIL = 1+3+4 con 2 ≤ t(2) < 2.5 · NO-GO = falla 2, 3 o 4.
  min_semanas_rojas: 30,
  min_senales_por_semana: 5,
  t_solido: 2.5,
  t_fragil: 2,
  t_placebo: 2,
  neto_min_por_operacion: 0.0030,
  // Sensibilidades: se reportan, NO deciden, NO se promueven.
  sens_umbrales_roja: Object.freeze([-0.01, -0.02, -0.025]),
  sens_tenencias: Object.freeze([5, 10]),     // sesiones desde la entrada (la de entrada cuenta como 1)
  sens_benchmark: 'SPY',
  sens_ema: Object.freeze({ rapida: 8, lenta: 21, min_cierres: 63 }),
  // Filtro de sector: solo ETFs con vela en la primera semana de la ventana.
  sens_sector_etfs: Object.freeze(['XLK', 'XLF', 'XLV', 'XLE', 'XLI', 'XLP', 'XLY', 'XLB', 'XLU', 'XLRE', 'XLC']),
});

// Sector GICS de HOY por símbolo (SPDR Select Sector). Solo lo usa la
// sensibilidad de sector. Es la clasificación ACTUAL aplicada hacia atrás
// (V, MA y PYPL eran tecnología hasta 2023; GOOGL/META hasta 2018) — otro
// sesgo declarado. Un símbolo fuera del mapa se excluye de esa sensibilidad y
// se cuenta; nunca se le inventa sector.
const SECTOR_ETF = Object.freeze({
  XLK: ['AAPL', 'MSFT', 'NVDA', 'AVGO', 'ORCL', 'ADBE', 'CRM', 'AMD', 'CSCO', 'ACN', 'INTC', 'QCOM', 'TXN', 'IBM',
    'NOW', 'INTU', 'MU', 'AMAT', 'ADI', 'LRCX', 'KLAC', 'PANW', 'SNPS', 'CDNS', 'MRVL', 'FTNT'],
  XLC: ['GOOGL', 'GOOG', 'META', 'NFLX', 'DIS', 'CMCSA', 'T', 'VZ', 'TMUS'],
  XLY: ['AMZN', 'TSLA', 'HD', 'MCD', 'NKE', 'LOW', 'SBUX', 'BKNG', 'TJX', 'CMG', 'ABNB'],
  XLF: ['MMC', 'JPM', 'V', 'MA', 'BAC', 'WFC', 'GS', 'MS', 'AXP', 'BLK', 'C', 'SCHW', 'SPGI', 'PYPL', 'COF'],
  XLV: ['UNH', 'JNJ', 'LLY', 'ABBV', 'MRK', 'PFE', 'TMO', 'ABT', 'DHR', 'BMY', 'AMGN', 'GILD', 'CVS', 'ISRG', 'VRTX'],
  XLE: ['XOM', 'CVX', 'COP', 'SLB'],
  XLI: ['CAT', 'BA', 'GE', 'HON', 'UNP', 'RTX', 'LMT', 'DE', 'UPS', 'GEV'],
  XLP: ['WMT', 'PG', 'KO', 'PEP', 'COST', 'PM', 'MO', 'MDLZ', 'CL'],
});
const SECTOR_DE = Object.freeze(Object.fromEntries(
  Object.entries(SECTOR_ETF).flatMap(([etf, syms]) => syms.map((s) => [s, etf]))
));

// ─────────────────── estadística ───────────────────

const media = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

function varianza(a) {
  if (a.length < 2) return null;
  const m = media(a);
  return a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1);
}

function mediana(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const h = Math.floor(s.length / 2);
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}

// t de la media. null (no NaN, no 0) si no hay con qué: un t inventado es
// peor que uno ausente.
function tMedia(a) {
  const v = varianza(a);
  if (v == null || !(v > 0)) return null;
  return media(a) / Math.sqrt(v / a.length);
}

// Welch: (m1−m2) / √(s1²/n1 + s2²/n2). Para señal vs placebo: son semanas
// DISTINTAS (rojas vs no rojas), no hay con qué parear.
function tWelch(a, b) {
  const va = varianza(a), vb = varianza(b);
  if (va == null || vb == null) return null;
  const se = Math.sqrt(va / a.length + vb / b.length);
  return se > 0 ? (media(a) - media(b)) / se : null;
}

// ─────────────────── semanas ───────────────────

// Lunes (UTC) de la semana calendario de una fecha 'YYYY-MM-DD'.
function lunesDe(fecha) {
  const d = new Date(fecha + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7;   // lunes = 0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

function viernesDe(lunes) {
  const d = new Date(lunes + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 4);
  return d.toISOString().slice(0, 10);
}

// Parte el calendario en semanas y decide cuáles entran. El calendario puede
// (y debe) traer sesiones anteriores a `desde`: el cierre de la semana
// anterior y el calentamiento de las EMAs salen de ahí. Sesiones posteriores
// a `hasta` se ignoran por completo: la ventana está congelada.
function construyeSemanas(calendario, { desde, hasta, minSesiones = CRITERIOS_FUERZA.min_sesiones_semana } = {}) {
  let n = calendario.length;
  if (hasta) while (n > 0 && calendario[n - 1] > hasta) n--;
  const todas = [];
  for (let i = 0; i < n; i++) {
    const lunes = lunesDe(calendario[i]);
    const ult = todas[todas.length - 1];
    if (ult && ult.lunes === lunes) ult.idx.push(i);
    else todas.push({ lunes, idx: [i] });
  }
  const ultimaFecha = n ? calendario[n - 1] : null;
  const conteo = { en_ventana: 0, cortas: 0, sin_semana_previa: 0, abiertas: 0, validas: 0 };
  const cortas = [];
  const validas = [];
  for (let k = 0; k < todas.length; k++) {
    const w = todas[k];
    const primera = calendario[w.idx[0]], ultima = calendario[w.idx[w.idx.length - 1]];
    if (desde && primera < desde) continue;   // semana que empieza antes de la ventana: fuera
    conteo.en_ventana++;
    // ¿Está cerrada? Solo si ya hay sesiones de una semana posterior, o si el
    // calendario llega hasta su viernes. Una semana a medias no es una semana.
    const cerrada = k < todas.length - 1 || viernesDe(w.lunes) <= ultimaFecha;
    if (!cerrada) { conteo.abiertas++; continue; }
    if (w.idx.length < minSesiones) { conteo.cortas++; cortas.push({ lunes: w.lunes, sesiones: w.idx.length }); continue; }
    if (k === 0) { conteo.sin_semana_previa++; continue; }
    const prev = todas[k - 1];
    conteo.validas++;
    validas.push({
      lunes: w.lunes, idx: w.idx, sesiones: w.idx.length,
      iPrev: prev.idx[prev.idx.length - 1],
      primera, ultima,
    });
  }
  return { semanas: validas, conteo, cortas, sesiones_usadas: n };
}

// ¿El calendario es de velas DIARIAS? Entre dos sesiones seguidas casi nunca
// pasan más de 5 días naturales (fin de semana largo). Si Yahoo devuelve
// velas semanales o mensuales esto da false y el endpoint se niega a seguir.
function calendarioEsDiario(calendario) {
  if (!Array.isArray(calendario) || calendario.length < 20) return false;
  let cortos = 0;
  for (let i = 1; i < calendario.length; i++) {
    const dias = (Date.parse(calendario[i] + 'T00:00:00Z') - Date.parse(calendario[i - 1] + 'T00:00:00Z')) / 86400000;
    if (dias <= 5) cortos++;
  }
  return cortos / (calendario.length - 1) >= 0.98;
}

// ─────────────────── piezas de precio ───────────────────

const ok = (x) => x != null && Number.isFinite(x) && x > 0;

// Primer y último índice con vela de una serie alineada: delimita la vida
// cotizada del símbolo para separar `sin_listar` de un hueco real.
function vidaCotizada(closes) {
  let a = -1, b = -1;
  for (let i = 0; i < closes.length; i++) if (ok(closes[i])) { if (a < 0) a = i; b = i; }
  return { desde: a, hasta: b };
}

// EMA sobre los cierres disponibles (los huecos se saltan, no se rellenan).
// Devuelve arreglo del largo de la serie; null hasta juntar `minCierres`.
function ema(closes, n, minCierres = n) {
  const out = new Array(closes.length).fill(null);
  const k = 2 / (n + 1);
  let e = null, vistos = 0;
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i];
    if (!ok(c)) { out[i] = vistos >= minCierres ? e : null; continue; }
    e = e == null ? c : c * k + e * (1 - k);
    vistos++;
    out[i] = vistos >= minCierres ? e : null;
  }
  return out;
}

// Índices de entrada y salida de una semana según la variante.
//   tenencia null → salida = última sesión de la semana.
//   tenencia N    → salida = cierre de la N-ésima sesión contando la de entrada.
//   entradaCierreS2 → se entra al cierre de la sesión 2 (EXPLORATORIO); la
//                     tenencia en sesiones se sigue contando desde la sesión 3.
function indicesOperacion(semana, { tenencia = null, sesionSenal = 2, sesionEntrada = 3 } = {}) {
  const i2 = semana.idx[sesionSenal - 1];
  const i3 = semana.idx[sesionEntrada - 1];
  const iFin = tenencia == null ? semana.idx[semana.idx.length - 1] : i3 + tenencia - 1;
  return { i2, i3, iFin };
}

// Retorno de una operación larga y su versión neta de costos (10 bp por lado
// sobre la pata larga).
function retornoOperacion(pEntrada, pSalida, costo) {
  return {
    bruto: pSalida / pEntrada - 1,
    neto: (pSalida * (1 - costo)) / (pEntrada * (1 + costo)) - 1,
  };
}

// ─────────────────── una pasada sobre (semana × símbolo) ───────────────────

function construyeObservaciones({ semanas, calendario, seriesAlineadas, qqq, bench, criterios,
  umbralRoja, tenencia = null, entradaCierreS2 = false, filtroEma = false, filtroSector = null,
  sectorDe = SECTOR_DE, etfs = {}, etfsElegibles = null }) {
  const c = criterios;
  const simbolos = Object.keys(seriesAlineadas).sort();
  const vidas = {}, emas = {};
  for (const s of simbolos) {
    vidas[s] = vidaCotizada(seriesAlineadas[s].closes);
    if (filtroEma) {
      emas[s] = {
        r: ema(seriesAlineadas[s].closes, c.sens_ema.rapida, c.sens_ema.min_cierres),
        l: ema(seriesAlineadas[s].closes, c.sens_ema.lenta, c.sens_ema.min_cierres),
      };
    }
  }
  const exclusiones = {
    sin_listar: 0, sin_vela_cierre_previo: 0, sin_vela_sesion_2: 0, sin_vela_entrada: 0, sin_vela_salida: 0,
  };
  const filtros = {};
  const cuenta = (m) => { filtros[m] = (filtros[m] || 0) + 1; };
  const porSemana = [];
  const semanasSinSalida = [];
  const semanasSinBenchmark = [];
  let paresEvaluados = 0;

  for (const w of semanas) {
    const { i2, i3, iFin } = indicesOperacion(w, { tenencia, sesionSenal: c.sesion_senal, sesionEntrada: c.sesion_entrada });
    const retQ = qqq.closes[i2] / qqq.closes[w.iPrev] - 1;
    const roja = retQ <= umbralRoja;
    // La salida tiene que existir DENTRO de la ventana congelada.
    if (iFin >= qqq.closes.length || !ok(qqq.closes[iFin])) { semanasSinSalida.push(w.lunes); continue; }
    const bE = entradaCierreS2 ? bench.closes[i2] : bench.opens[i3];
    const bS = bench.closes[iFin];
    if (!ok(bE) || !ok(bS)) { semanasSinBenchmark.push(w.lunes); continue; }
    const retBench = bS / bE - 1;

    const fila = { lunes: w.lunes, sesiones: w.sesiones, roja, ret_qqq_tramo: retQ, ret_bench: retBench,
      fecha_senal: calendario[i2], fecha_entrada: calendario[entradaCierreS2 ? i2 : i3], fecha_salida: calendario[iFin],
      senal: [], control: [], placebo: [] };

    for (const s of simbolos) {
      const { opens, closes } = seriesAlineadas[s];
      paresEvaluados++;
      const v = vidas[s];
      if (v.desde < 0 || w.iPrev < v.desde || iFin > v.hasta) { exclusiones.sin_listar++; continue; }
      const cPrev = closes[w.iPrev], c2 = closes[i2];
      const pE = entradaCierreS2 ? c2 : opens[i3];
      const pS = closes[iFin];
      if (!ok(cPrev)) { exclusiones.sin_vela_cierre_previo++; continue; }
      if (!ok(c2)) { exclusiones.sin_vela_sesion_2++; continue; }
      if (!ok(pE)) { exclusiones.sin_vela_entrada++; continue; }
      if (!ok(pS)) { exclusiones.sin_vela_salida++; continue; }

      const tramo = c2 / cPrev - 1;
      let grupo = null;
      if (roja) grupo = tramo >= c.umbral_senal ? 'senal' : 'control';
      else if (tramo - retQ >= c.umbral_placebo) grupo = 'placebo';
      if (!grupo) continue;

      // Filtros de sensibilidad: se aplican IGUAL a los tres grupos, con datos
      // ≤ cierre de la sesión 2.
      if (filtroEma) {
        const r = emas[s].r[i2], l = emas[s].l[i2];
        if (r == null || l == null) { cuenta('ema_sin_historia'); continue; }
        if (!(r > l)) { cuenta('ema_no_alcista'); continue; }
      }
      if (filtroSector) {
        const etf = sectorDe[s];
        if (!etf) { cuenta('sector_sin_mapa'); continue; }
        if (etfsElegibles && !etfsElegibles.has(etf)) { cuenta('sector_etf_sin_historia'); continue; }
        const e = etfs[etf];
        const ePrev = e && e.closes[w.iPrev], e2 = e && e.closes[i2];
        if (!ok(ePrev) || !ok(e2)) { cuenta('sector_sin_vela'); continue; }
        const retSector = e2 / ePrev - 1;
        const pasa = filtroSector === 'rojo' ? retSector < 0 : retSector >= 0;
        if (!pasa) { cuenta('sector_fuera_del_filtro'); continue; }
      }

      const op = retornoOperacion(pE, pS, c.costo_por_lado);
      fila[grupo].push({ symbol: s, tramo, exceso: op.bruto - retBench, exceso_neto: op.neto - retBench });
    }
    porSemana.push(fila);
  }
  return { porSemana, exclusiones, filtros, paresEvaluados, semanasSinSalida, semanasSinBenchmark };
}

// ─────────────────── resúmenes ───────────────────

// Un grupo: operaciones sueltas (N, media por operación) y la serie SEMANAL
// (un número por semana = promedio de sus operaciones), que es la de la t.
function resumenGrupo(porSemana, grupo) {
  const ops = [], serie = [], serieBruta = [];
  for (const w of porSemana) {
    const g = w[grupo];
    if (!g.length) continue;
    for (const o of g) ops.push(o);
    serie.push(media(g.map((o) => o.exceso_neto)));
    serieBruta.push(media(g.map((o) => o.exceso)));
  }
  const netos = ops.map((o) => o.exceso_neto);
  return {
    n: ops.length,
    semanas: serie.length,
    media_bruta_por_operacion: media(ops.map((o) => o.exceso)),
    media_neta_por_operacion: media(netos),
    mediana_neta_por_operacion: mediana(netos),
    pct_positivos: ops.length ? netos.filter((x) => x > 0).length / ops.length : null,
    media_semanal_bruta: media(serieBruta),
    media_semanal_neta: media(serie),
    t_semanal: tMedia(serie),
    pct_semanas_positivas: serie.length ? serie.filter((x) => x > 0).length / serie.length : null,
    _serie: serie,
  };
}

// SEÑAL − CONTROL: mismas semanas → diferencia PAREADA semana a semana.
function difPareada(porSemana, a, b) {
  const d = [];
  for (const w of porSemana) {
    if (!w[a].length || !w[b].length) continue;
    d.push(media(w[a].map((o) => o.exceso_neto)) - media(w[b].map((o) => o.exceso_neto)));
  }
  return { dif: media(d), t: tMedia(d), semanas: d.length };
}

// ─────────────────── veredicto ───────────────────

function veredicto({ semanas_rojas, senales_por_semana, media_semanal, t_semanal, dif_placebo, t_dif_placebo,
  neto_por_operacion }, c = CRITERIOS_FUERZA) {
  const num = (x) => x != null && Number.isFinite(x);
  const cumple = {
    c1_muestra: semanas_rojas >= c.min_semanas_rojas && num(senales_por_semana) && senales_por_semana >= c.min_senales_por_semana,
    c2_media_semanal: num(t_semanal) && num(media_semanal) && media_semanal > 0 && t_semanal >= c.t_solido,
    c2_fragil: num(t_semanal) && num(media_semanal) && media_semanal > 0 && t_semanal >= c.t_fragil && t_semanal < c.t_solido,
    c3_vs_placebo: num(t_dif_placebo) && num(dif_placebo) && dif_placebo > 0 && t_dif_placebo >= c.t_placebo,
    c4_neto: num(neto_por_operacion) && neto_por_operacion >= c.neto_min_por_operacion,
  };
  let v;
  if (!cumple.c1_muestra) v = 'INCONCLUSO';
  else if (cumple.c2_media_semanal && cumple.c3_vs_placebo && cumple.c4_neto) v = 'GO';
  else if (cumple.c2_fragil && cumple.c3_vs_placebo && cumple.c4_neto) v = 'GO FRÁGIL';
  else v = 'NO-GO';
  // La t cruzó el umbral PERO con signo negativo: se avisa, nunca es GO.
  const avisos = [];
  if (num(t_semanal) && t_semanal <= -c.t_fragil) {
    avisos.push(`t semanal = ${t_semanal.toFixed(2)} ≤ −${t_semanal <= -c.t_solido ? c.t_solido : c.t_fragil}: `
      + 'la t pasa el umbral con SIGNO NEGATIVO. La señal pierde contra el QQQ; no es GO.');
  }
  if (num(t_dif_placebo) && t_dif_placebo <= -c.t_placebo) {
    avisos.push(`t(señal − placebo) = ${t_dif_placebo.toFixed(2)} ≤ −${c.t_placebo}: `
      + 'la señal rinde MENOS que el placebo con significancia. No es GO.');
  }
  return { veredicto: v, cumple, signo_negativo: avisos.length > 0, avisos };
}

// ─────────────────── una corrida completa ───────────────────

// series: { SYM: {opens, closes} } alineadas al calendario del QQQ.
// qqq / spy: {opens, closes} alineadas. etfs: { XLK: {opens, closes}, ... }.
function corre({ calendario, seriesAlineadas, qqq, spy = null, etfs = {}, criterios = CRITERIOS_FUERZA,
  umbralRoja, tenencia = null, benchmark = null, entradaCierreS2 = false, filtroEma = false, filtroSector = null,
  sectorDe = SECTOR_DE }) {
  const c = criterios;
  umbralRoja = umbralRoja ?? c.umbral_semana_roja;
  const usaSpy = benchmark === c.sens_benchmark;
  const sem = construyeSemanas(calendario, { desde: c.desde, hasta: c.hasta, minSesiones: c.min_sesiones_semana });
  // Recorte duro a la ventana congelada: nada posterior a `hasta` existe.
  const n = sem.sesiones_usadas;
  const corta = (s) => ({ opens: s.opens.slice(0, n), closes: s.closes.slice(0, n) });
  const series = {};
  for (const s of Object.keys(seriesAlineadas)) series[s] = corta(seriesAlineadas[s]);
  const q = corta(qqq);
  const bench = usaSpy ? (spy ? corta(spy) : { opens: [], closes: [] }) : q;
  const etfsC = {};
  for (const e of Object.keys(etfs)) etfsC[e] = corta(etfs[e]);

  // Historia de cada ETF de sector y cuáles califican (vela en la primera
  // semana válida de la ventana).
  const primeraSemana = sem.semanas[0] || null;
  const historiaEtf = {};
  const elegibles = new Set();
  for (const e of c.sens_sector_etfs) {
    const serie = etfsC[e];
    const v = serie ? vidaCotizada(serie.closes) : { desde: -1 };
    const desde = v.desde >= 0 ? calendario[v.desde] : null;
    const suficiente = !!(primeraSemana && v.desde >= 0 && v.desde <= primeraSemana.iPrev);
    historiaEtf[e] = { existe_desde: desde, historia_suficiente: suficiente };
    if (suficiente) elegibles.add(e);
  }

  const o = construyeObservaciones({
    semanas: sem.semanas, calendario, seriesAlineadas: series, qqq: q, bench, criterios: c,
    umbralRoja, tenencia, entradaCierreS2, filtroEma, filtroSector, sectorDe, etfs: etfsC, etfsElegibles: elegibles,
  });

  const rojas = o.porSemana.filter((w) => w.roja);
  const noRojas = o.porSemana.filter((w) => !w.roja);
  const S = resumenGrupo(rojas, 'senal');
  const C = resumenGrupo(rojas, 'control');
  const P = resumenGrupo(noRojas, 'placebo');
  // Señales por semana roja: el denominador son TODAS las semanas rojas, con
  // o sin señales (una semana roja sin ninguna cuenta como 0).
  const senalesPorSemana = rojas.length ? S.n / rojas.length : null;
  const difPlacebo = {
    dif: S.media_semanal_neta != null && P.media_semanal_neta != null ? S.media_semanal_neta - P.media_semanal_neta : null,
    t: tWelch(S._serie, P._serie),
  };
  const difControl = difPareada(rojas, 'senal', 'control');

  const v = veredicto({
    semanas_rojas: rojas.length, senales_por_semana: senalesPorSemana,
    media_semanal: S.media_semanal_neta, t_semanal: S.t_semanal,
    dif_placebo: difPlacebo.dif, t_dif_placebo: difPlacebo.t,
    neto_por_operacion: S.media_neta_por_operacion,
  }, c);

  const velasFaltantes = o.exclusiones.sin_vela_cierre_previo + o.exclusiones.sin_vela_sesion_2
    + o.exclusiones.sin_vela_entrada + o.exclusiones.sin_vela_salida;
  const limpia = (g) => { const { _serie, ...resto } = g; return resto; };

  return {
    especificacion: {
      umbral_semana_roja: umbralRoja,
      tenencia: tenencia == null ? 'fin de semana' : `${tenencia} sesiones desde la entrada`,
      benchmark_medida: usaSpy ? c.sens_benchmark : c.benchmark,
      entrada: entradaCierreS2 ? 'cierre de la sesión 2' : 'apertura de la sesión 3',
      filtro_ema: filtroEma, filtro_sector: filtroSector,
    },
    cobertura: {
      ventana: { desde: c.desde, hasta: c.hasta },
      sesiones_en_calendario: n,
      ultima_sesion: n ? calendario[n - 1] : null,
      simbolos: Object.keys(series).length,
      semanas_totales: sem.conteo.en_ventana,
      semanas_cortas: sem.conteo.cortas,
      semanas_abiertas: sem.conteo.abiertas,
      semanas_sin_semana_previa: sem.conteo.sin_semana_previa,
      semanas_validas: sem.conteo.validas,
      semanas_sin_salida_en_ventana: o.semanasSinSalida.length,
      semanas_sin_benchmark: o.semanasSinBenchmark.length,
      semanas_evaluadas: o.porSemana.length,
      semanas_rojas: rojas.length,
      semanas_no_rojas: noRojas.length,
      semanas_rojas_con_senal: S.semanas,
      semanas_rojas_sin_senal: rojas.length - S.semanas,
      semanas_con_placebo: P.semanas,
      senales: S.n,
      controles: C.n,
      placebos: P.n,
      senales_por_semana_roja: senalesPorSemana,
      controles_por_semana_roja: rojas.length ? C.n / rojas.length : null,
      pares_evaluados: o.paresEvaluados,
      exclusiones: { ...o.exclusiones, velas_faltantes: velasFaltantes },
      excluidas_por_filtro: o.filtros,
      detalle_semanas_cortas: sem.cortas,
    },
    grupos: { senal: limpia(S), control: limpia(C), placebo: limpia(P) },
    diferencias: { senal_menos_placebo: difPlacebo, senal_menos_control: difControl },
    sector_etfs: historiaEtf,
    ...v,
    _obs: o.porSemana,
  };
}

// ─────────────────── resumen en español ───────────────────

const pct = (x, d = 2) => (x == null || !Number.isFinite(x) ? 'n/d' : (x * 100).toFixed(d) + '%');
const num = (x, d = 2) => (x == null || !Number.isFinite(x) ? 'n/d' : x.toFixed(d));
const marca = (b) => (b ? '✅' : '❌');

const SESGO_SUPERVIVENCIA = 'SESGO DE SUPERVIVENCIA: el universo son los símbolos que HOY están en `pead_earnings` '
  + '(elegidos por liquidez actual), aplicados hacia atrás hasta 2010. Las empresas que quebraron, fueron absorbidas '
  + 'o dejaron de ser líquidas no están. Eso infla el retorno de comprar "las que aguantan": las que aguantaron y '
  + 'luego murieron no cuentan. Un GO con t apenas arriba del umbral es FRÁGIL por construcción; un NO-GO es más creíble que un GO.';

function filaGrupo(nombre, g) {
  return `| ${nombre} | ${g.n} | ${g.semanas} | ${pct(g.media_bruta_por_operacion)} | ${pct(g.media_neta_por_operacion)} `
    + `| ${pct(g.pct_positivos, 1)} | ${pct(g.media_semanal_neta)} | ${num(g.t_semanal)} | ${pct(g.pct_semanas_positivas, 1)} |`;
}

function lineaCorta(titulo, r) {
  const g = r.grupos.senal, cv = r.cobertura;
  return `**${titulo}** → ${r.veredicto} (no decide)${r.signo_negativo ? ' ⚠️ signo negativo' : ''}`
    + ` · rojas ${cv.semanas_rojas} · señales ${g.n} (${num(cv.senales_por_semana_roja, 1)}/sem)`
    + ` · media semanal neta ${pct(g.media_semanal_neta)} t ${num(g.t_semanal)}`
    + ` · S−P ${pct(r.diferencias.senal_menos_placebo.dif)} t ${num(r.diferencias.senal_menos_placebo.t)}`
    + ` · S−C ${pct(r.diferencias.senal_menos_control.dif)} t ${num(r.diferencias.senal_menos_control.t)}`
    + ` · neto/op ${pct(g.media_neta_por_operacion)}`;
}

function renderCobertura(s, L) {
  const cv = s.principal.cobertura, d = s.datos, x = cv.exclusiones;
  L.push('## 1. Cobertura (PARAR y revisar antes de leer resultados)');
  L.push('');
  L.push(`- Ventana congelada: ${cv.ventana.desde} → ${cv.ventana.hasta} · última sesión con datos: ${cv.ultima_sesion || 'n/d'}`
    + (cv.ultima_sesion && cv.ultima_sesion < cv.ventana.hasta ? ' ⚠️ los datos NO llegan al final de la ventana' : ''));
  L.push(`- Universo: ${d.simbolos_universo} símbolos de \`pead_earnings\` · con precios ${d.simbolos_con_precios}`
    + (d.sin_precios.length ? ` · SIN precios en Yahoo (fuera del análisis): ${d.sin_precios.join(', ')}` : ''));
  L.push(`- **Semanas totales en la ventana: ${cv.semanas_totales}** · válidas ${cv.semanas_validas}`
    + ` · descartadas por cortas (< ${s.criterios.min_sesiones_semana} sesiones): ${cv.semanas_cortas}`
    + ` · abiertas (sin cerrar): ${cv.semanas_abiertas} · sin semana previa: ${cv.semanas_sin_semana_previa}`);
  L.push(`- **Semanas rojas: ${cv.semanas_rojas}** de ${cv.semanas_evaluadas} evaluadas`
    + ` (con al menos una señal: ${cv.semanas_rojas_con_senal} · sin ninguna: ${cv.semanas_rojas_sin_senal}) · no rojas: ${cv.semanas_no_rojas}`);
  L.push(`- **Señales por semana roja: ${num(cv.senales_por_semana_roja, 1)}** (${cv.senales} señales)`
    + ` · controles por semana roja: ${num(cv.controles_por_semana_roja, 1)} (${cv.controles})`
    + ` · placebo: ${cv.placebos} operaciones en ${cv.semanas_con_placebo} semanas no rojas`);
  L.push(`- **Exclusiones por motivo** (pares símbolo × semana, de ${cv.pares_evaluados} evaluados):`
    + ` velas faltantes ${x.velas_faltantes} (cierre previo ${x.sin_vela_cierre_previo} · sesión 2 ${x.sin_vela_sesion_2}`
    + ` · entrada ${x.sin_vela_entrada} · salida ${x.sin_vela_salida}) · símbolo sin listar en esa semana ${x.sin_listar}`
    + ` · semanas cortas ${cv.semanas_cortas}`);
  if (cv.semanas_sin_benchmark) L.push(`- Semanas sin vela del benchmark de medida: ${cv.semanas_sin_benchmark}`);
  if (cv.semanas_sin_salida_en_ventana) L.push(`- Semanas cuya salida cae fuera de la ventana: ${cv.semanas_sin_salida_en_ventana}`);
  L.push('');
  L.push(`> ⚠️ ${SESGO_SUPERVIVENCIA}`);
  L.push('');
}

function renderResumenMarkdown(s) {
  const c = s.criterios, p = s.principal, L = [];
  L.push('# FUERZA RELATIVA EN SEMANAS ROJAS — ¿las que aguantan le ganan al QQQ?');
  L.push('');
  L.push(`Generado ${s.generado_en} · solo lectura · criterios congelados en \`CRITERIOS_FUERZA\``);
  L.push('');
  renderCobertura(s, L);
  if (s.solo_cobertura) {
    L.push('_Solo cobertura (?solo=cobertura). Quita el parámetro para ver resultados._');
    return L.join('\n');
  }
  const g = p.grupos, cv = p.cobertura, dP = p.diferencias.senal_menos_placebo, dC = p.diferencias.senal_menos_control;
  L.push(`## 2. VEREDICTO: ${p.veredicto}`);
  L.push('');
  for (const a of p.avisos) { L.push(`> ⚠️ **AVISO:** ${a}`); L.push(''); }
  L.push('| Criterio | Resultado | ¿Pasa? |');
  L.push('|---|---|---|');
  L.push(`| (1) Muestra: ≥ ${c.min_semanas_rojas} semanas rojas y ≥ ${c.min_senales_por_semana} señales promedio por semana | ${cv.semanas_rojas} semanas · ${num(cv.senales_por_semana_roja, 1)} señales/sem | ${marca(p.cumple.c1_muestra)} |`);
  L.push(`| (2) Media semanal del exceso neto > 0 con t ≥ ${c.t_solido} | ${pct(g.senal.media_semanal_neta)} · t ${num(g.senal.t_semanal)} | ${marca(p.cumple.c2_media_semanal)}${p.cumple.c2_fragil ? ' (frágil: t en [' + c.t_fragil + ', ' + c.t_solido + '))' : ''} |`);
  L.push(`| (3) Señal − placebo > 0 con t ≥ ${c.t_placebo} (Welch, series semanales) | ${pct(dP.dif)} · t ${num(dP.t)} | ${marca(p.cumple.c3_vs_placebo)} |`);
  L.push(`| (4) Exceso neto ≥ ${pct(c.neto_min_por_operacion)} por operación | ${pct(g.senal.media_neta_por_operacion)} | ${marca(p.cumple.c4_neto)} |`);
  L.push('');
  L.push(`GO = 1+2+3+4 · GO FRÁGIL = 1+3+4 con ${c.t_fragil} ≤ t < ${c.t_solido} · NO-GO = falla 2, 3 o 4 · sin (1) → INCONCLUSO.`);
  L.push('');
  L.push(`## 3. Grupos (exceso vs ${p.especificacion.benchmark_medida}, ${p.especificacion.entrada} → cierre de la última sesión)`);
  L.push('');
  L.push('| Grupo | N ops | semanas | bruto/op | neto/op | % ops > 0 | media semanal neta | t (semanal) | % semanas > 0 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  L.push(filaGrupo('SEÑAL (roja, acción ≥ 0%)', g.senal));
  L.push(filaGrupo('CONTROL (roja, acción < 0%)', g.control));
  L.push(filaGrupo('PLACEBO (no roja, exceso ≥ +1.5 pts)', g.placebo));
  L.push('');
  L.push(`- SEÑAL − PLACEBO: ${pct(dP.dif)} · t Welch ${num(dP.t)} (semanas distintas)`);
  L.push(`- SEÑAL − CONTROL: ${pct(dC.dif)} · t pareada ${num(dC.t)} sobre ${dC.semanas} semanas (informativo, no decide)`);
  L.push('- Si SEÑAL ≈ PLACEBO, lo que haya es momentum de dos días, no "fuerza en la caída".');
  L.push('');
  L.push('## 4. Sensibilidades (se reportan, NO deciden, NO se promueven)');
  L.push('');
  for (const x of s.sensibilidades) {
    L.push(lineaCorta(x.nombre, x.resultado));
    if (x.nota) L.push(`  - ${x.nota}`);
    const f = x.resultado.cobertura.excluidas_por_filtro;
    if (Object.keys(f).length) L.push(`  - Excluidas por el filtro: ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    L.push('');
  }
  L.push('### ETFs de sector: desde cuándo existe cada uno');
  L.push('');
  L.push('| ETF | Primera vela | ¿Historia suficiente? |');
  L.push('|---|---|---|');
  for (const [e, h] of Object.entries(p.sector_etfs)) {
    L.push(`| ${e} | ${h.existe_desde || 'sin datos'} | ${h.historia_suficiente ? 'sí' : 'no — sus acciones quedan fuera del filtro de sector'} |`);
  }
  L.push('');
  if (s.datos.sin_sector.length) {
    L.push(`Símbolos del universo sin sector en el mapa (fuera del filtro de sector): ${s.datos.sin_sector.join(', ')}`);
    L.push('');
  }
  L.push('## 5. EXPLORATORIO (etiquetado, no decide)');
  L.push('');
  for (const x of s.exploratorio) {
    L.push(`**[EXPLORATORIO] ${x.nombre}** — ${x.por_que}`);
    L.push(`- ${lineaCorta('Resultado', x.resultado)}`);
    L.push('');
  }
  L.push('## 6. Caveats pre-registrados');
  L.push('');
  L.push(`- ${SESGO_SUPERVIVENCIA}`);
  L.push('- El sector de cada acción es el GICS de HOY aplicado hacia atrás.');
  L.push('- Las tenencias de 5 y 10 sesiones se solapan entre semanas rojas consecutivas: su t semanal está inflada.');
  L.push('- Apertura de la sesión 3 = precio de subasta de Yahoo; el fill real puede ser peor que 10 bp en nombres chicos o días de pánico.');
  L.push('- El exceso es largo acción / corto QQQ sin ajustar por beta: una acción defensiva "gana" en semanas que siguen cayendo solo por beta baja. El CONTROL y el PLACEBO están para leer eso.');
  return L.join('\n');
}

export {
  CRITERIOS_FUERZA, SECTOR_ETF, SECTOR_DE, SESGO_SUPERVIVENCIA,
  media, varianza, mediana, tMedia, tWelch,
  lunesDe, viernesDe, construyeSemanas, calendarioEsDiario, vidaCotizada, ema, indicesOperacion, retornoOperacion,
  construyeObservaciones, resumenGrupo, difPareada, veredicto, corre,
  renderResumenMarkdown, pct, num,
};
