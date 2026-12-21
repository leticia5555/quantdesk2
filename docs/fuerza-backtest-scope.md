# FUERZA RELATIVA EN SEMANAS ROJAS — ¿las que aguantan le ganan al QQQ?

**Backtest PRE-REGISTRADO, séptimo de la serie.** Mismo playbook que
`/api/fuga-analyze`: los criterios viven en un solo objeto congelado,
`CRITERIOS_FUERZA` (`api/_lib/fuerza-analyze.js`), pineados por
`tests/fuerza-analyze.test.mjs`. Mover una portería rompe un test y se ve en el diff.

**Estado: CERRADO — veredicto NO-GO.** La corrida oficial (cobertura y
veredicto) la hizo Lety desde su terminal contra el endpoint desplegado, tras
el merge, el 20-dic-2026 a las 19:25 hora de Monterrey
(2026-12-21T01:25Z). Los criterios no se tocaron entre el
pre-registro y la corrida. Las cifras de esa corrida no están copiadas en este
documento: aquí solo consta el veredicto.

Antes del merge, la máquina se construyó en un sandbox sin `DATABASE_URL`
(Neon): ahí solo se verificó la descarga de Yahoo y se corrió la cobertura con
el universo v0 de `api/_lib/pead-universe.js` como sustituto (§7.1), sin mirar
resultados. Los números de los tests son sintéticos.

---

## 1. La pregunta

Cuando el QQQ abre la semana cayendo fuerte, algunas acciones no caen. ¿Esa
fuerza relativa en plena caída predice que le ganan al QQQ el resto de la semana?

- **H1:** las acciones que aguantan dos sesiones rojas le ganan al QQQ de la
  apertura de la sesión 3 al cierre de la semana, neto de costos.
- **H0 (la apuesta):** aguantar dos días no predice nada; lo que haya es beta
  baja, momentum de dos días o ruido.

## 2. Especificación principal (una sola)

| Pieza | Definición |
|---|---|
| Universo | símbolos distintos de `pead_earnings` (un `SELECT`) |
| Benchmark | QQQ |
| Ventana | 2010-01-01 a 2026-12-18, congelada (no es parámetro) |
| Precios | velas diarias ajustadas de Yahoo vía `api/_lib/yahoo-daily.js` (open y close en la misma escala) |
| Calendario | el del QQQ |
| Semana | sesiones entre un cierre de última sesión semanal y el siguiente (= semana calendario lunes–viernes) |
| Semanas cortas | menos de 4 sesiones: se descartan **y se cuentan** |
| Tramo de señal | cierre de la semana anterior → cierre de la sesión 2 |
| Semana roja | retorno del QQQ en el tramo de señal ≤ −1.5 % |
| SEÑAL | semana roja y retorno de la acción en ese mismo tramo ≥ 0 % |
| CONTROL | mismo universo, mismas semanas rojas, retorno de la acción < 0 % en el tramo |
| PLACEBO | semanas **no** rojas, acciones con exceso vs QQQ ≥ +1.5 puntos en las sesiones 1–2 |
| Entrada | apertura de la sesión 3 |
| Salida | cierre de la última sesión de la semana |
| Medida | retorno acción − retorno QQQ, ambos de apertura s3 a cierre de última sesión |
| Costos | 10 bp por lado |
| Unidad estadística | **la semana**: todas las señales de una semana se promedian en un número; la t se calcula sobre la serie semanal |

### 2.1 Decisiones declaradas antes de correr

Cosas que el diseño no dice y que hubo que fijar. Todas se tomaron sin ver
datos y en la dirección conservadora.

- **Costos sobre la pata larga.** Los 10 bp por lado se cobran a la acción
  (entrada y salida): `neto = cierre·(1−c) / apertura·(1+c) − 1 − ret(QQQ)`.
  La pata del QQQ es la vara de medir, no una posición.
- **El criterio (4) es por operación, no por semana.** "Exceso neto ≥ +0.30 %
  por operación" = promedio simple sobre todas las operaciones de SEÑAL. Los
  criterios (2) y (3) sí son sobre la serie semanal.
- **Señales por semana roja: el denominador son todas las semanas rojas**, con
  o sin señales. Una semana roja sin ninguna cuenta como 0 en ese promedio (y
  no aporta a la serie semanal, porque no hay nada que promediar).
- **Señal − placebo: Welch** sobre las dos series semanales netas. Son semanas
  distintas (rojas vs no rojas), no hay con qué parear.
- **Señal − control: pareada por semana.** Mismas semanas → diferencia semana a
  semana. Se reporta; **no decide**.
- **El cierre de la semana anterior puede ser anterior a 2010-01-01** (o venir
  de una semana corta): es un precio de referencia. Lo que tiene que caer en la
  ventana son las sesiones de la semana que se opera.
- **Semana abierta.** Una semana sin cerrar (el calendario no llega a su
  viernes ni hay sesiones posteriores) no es una semana: se cuenta aparte.
- **Nada posterior a 2026-12-18 existe.** El calendario se corta ahí. Una
  tenencia de 5 o 10 sesiones cuya salida caiga después se cae y se cuenta.
- **Velas faltantes no se rellenan.** Un par (símbolo, semana) necesita cuatro
  precios — cierre previo, cierre de s2, entrada, salida. Si falta uno, el par
  se cae con su motivo. Se distingue `sin_listar` (la semana cae fuera de la
  vida cotizada del símbolo) de un hueco real.
- **Fronteras inclusivas tal como están escritas:** roja si `≤ −1.5 %`, señal
  si `≥ 0 %`, placebo si `≥ +1.5 pts`, t `≥` umbral, neto `≥ +0.30 %`.

## 3. Veredicto (solo caso base)

1. **Muestra:** ≥ 30 semanas rojas y ≥ 5 señales promedio por semana. Si no:
   **INCONCLUSO**.
2. Media semanal del exceso neto > 0 con t ≥ 2.5.
3. Señal menos placebo > 0 con t ≥ 2.
4. Exceso neto ≥ +0.30 % por operación.

- **GO** = 1 + 2 + 3 + 4.
- **GO FRÁGIL** = 1 + 3 + 4 con 2 ≤ t < 2.5 en (2).
- **NO-GO** = falla 2, 3 o 4.
- **Signo negativo.** Si la t cruza el umbral con signo negativo (t semanal
  ≤ −2, o t de señal − placebo ≤ −2) el reporte lo **avisa** arriba del todo.
  No es GO: es evidencia de que la señal pierde.

## 4. Sensibilidades (se reportan, NO deciden, NO se promueven)

1. Umbral de semana roja −1 %, −2 %, −2.5 %.
2. Tenencia de 5 y 10 sesiones desde la entrada. *N sesiones = cierre de la
   N-ésima sesión contando la de entrada.* Se solapan entre semanas rojas
   consecutivas: su t semanal está inflada, y el reporte lo dice.
3. Exceso vs SPY. *Semana roja, señal y placebo se siguen definiendo con QQQ;
   solo cambia contra qué se mide el exceso.*
4. Filtro EMA 8 > EMA 21 al cierre de la sesión 2. *EMA sobre cierres diarios
   ajustados de la acción, con al menos 63 cierres de calentamiento. Se aplica
   igual a señal, control y placebo.*
5. Filtro de sector con ETFs que tengan historia suficiente. **El diseño no
   define qué filtra; se fijó así:** se reportan las dos mitades —
   - *sector en rojo*: el ETF del sector cayó (< 0 %) en el tramo de señal. La
     acción aguanta aunque su sector no: fuerza propia.
   - *sector en verde*: el ETF no cayó (≥ 0 %). La acción aguanta porque su
     sector aguanta.

   ETFs: SPDR Select Sector (XLK, XLF, XLV, XLE, XLI, XLP, XLY, XLB, XLU, XLRE,
   XLC). *Historia suficiente* = tiene vela en el cierre previo a la primera
   semana de la ventana. XLRE (2015) y XLC (2018) no la tienen: sus acciones
   quedan **fuera** de esta sensibilidad en toda la ventana, contadas. El
   reporte lista la primera vela de cada ETF según lo que devuelva Yahoo.

**EXPLORATORIO (etiquetado):** entrada al cierre de la sesión 2. Opera al mismo
precio que define la señal — no es ejecutable tal cual. Sirve para medir cuánto
se va en el overnight hacia la apertura de la sesión 3.

## 5. El reporte abre con cobertura

Antes de cualquier resultado: semanas totales en la ventana, semanas válidas,
semanas rojas (con y sin señales), señales por semana roja, y exclusiones por
motivo — velas faltantes (desglosadas en cierre previo / sesión 2 / entrada /
salida), símbolos sin listar, semanas cortas, símbolos sin precios en Yahoo.
`?solo=cobertura` devuelve solo eso.

## 6. Sesgos y caveats pre-registrados

- **Sesgo de supervivencia.** El universo son los símbolos que HOY están en
  `pead_earnings`, elegidos por liquidez actual, aplicados 17 años hacia atrás.
  Las que quebraron, fueron absorbidas o dejaron de ser líquidas no están. En
  esta idea el sesgo empuja **a favor**: de "las que aguantaron la caída" solo
  vemos las que además sobrevivieron hasta 2026. Un GO con t apenas sobre el
  umbral es frágil por construcción; un NO-GO es más creíble que un GO.
  `api/_lib/pead-universe.js` ya lo advertía: ese universo sirve para ~3 años.
- **Sector de hoy hacia atrás.** El mapa símbolo → ETF es el GICS actual (V, MA
  y PYPL eran tecnología hasta 2023). Solo afecta a la sensibilidad de sector.
- **Sin ajuste por beta.** El exceso es acción menos QQQ, uno a uno. Una acción
  defensiva "gana" si la semana sigue cayendo solo por tener beta baja. CONTROL
  y PLACEBO están para leer eso; la sensibilidad vs SPY también.
- **Apertura de la sesión 3** = precio de subasta de Yahoo. En días de pánico
  el fill real puede costar más de 10 bp.
- **Universo desigual en el tiempo.** Los símbolos listados después de 2010
  entran cuando empiezan a cotizar: hay menos nombres al principio.

## 7. Cómo correrlo

```bash
# Paso 1 — SOLO cobertura. Parar y revisarla antes de leer resultados.
curl -s -H "Authorization: Bearer $CRON_SECRET" \
  "https://quantdesk2.vercel.app/api/fuerza-analyze?solo=cobertura&format=md"
```

```bash
# Paso 2 — el veredicto. ?obs=1 agrega el detalle semana a semana al JSON.
curl -s -H "Authorization: Bearer $CRON_SECRET" \
  "https://quantdesk2.vercel.app/api/fuerza-analyze?format=md"
```

### 7.1 Lo que sí se verificó contra Yahoo real (21-dic-2026)

- **`range=max` no sirve.** Con `interval=1d&range=max` Yahoo devuelve velas
  mensuales (QQQ: 334 velas desde 1999). El endpoint pide una ventana fija
  `period1/period2` (2009-01-01 → 2026-12-18), que sí devuelve diarias (QQQ:
  4 519 velas), y **se niega a correr (502) si el calendario no es diario**.
- **Cobertura con el universo v0** (99 símbolos; NO es la lectura de Neon, y
  `pead_earnings` puede traer otros): 885 semanas en la ventana, 884 válidas,
  1 corta; 112 semanas rojas (3 sin ninguna señal); 16.6 señales por semana
  roja (1 857 señales); 0 velas faltantes; 2 168 pares símbolo × semana sin
  listar; MMC sin precios en Yahoo. Con esos números el criterio (1) de muestra
  pasaría. **No se miró ningún resultado.**

En el paso 1 de la corrida oficial hay que comparar contra esto: última sesión
2026-12-18, ~885 semanas, ~112 rojas. Si difiere mucho, parar.

## 8. Archivos

| Archivo | Qué hace |
|---|---|
| `api/_lib/fuerza-analyze.js` | Lógica pura: `CRITERIOS_FUERZA`, semanas, grupos, placebo, filtros, serie semanal, veredicto, markdown. |
| `api/fuerza-analyze.js` | Endpoint: gate, un `SELECT` a Neon, Yahoo ajustado, principal + 9 sensibilidades + 1 exploratorio. |
| `tests/fuerza-analyze.test.mjs` | Gate, solo-lectura, criterios pineados, fronteras del veredicto, semanas, caso a mano con precios exactos, cero look-ahead, velas faltantes, y sintéticos: fuerza → GO · nulo → NO-GO · momentum → NO-GO por (3) · reversión → NO-GO con aviso · muestra corta → INCONCLUSO. |
