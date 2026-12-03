// estudio.js
// Orquestador de los 3 estudios independientes. Cada uno corre todas sus
// fuentes y escribe SOLO su hoja del Sheet "Fare Tracker Internacional" y
// su propio CSV (output/estudio_<x>.csv):
//
//   node estudio.js --estudio=ccs-mia   -> hoja "CCS-MIA" (CCS<->MIA)
//   node estudio.js --estudio=eze-ccs   -> hoja "EZE-CCS" (EZE<->CCS) +
//                                          Frecuencias_Futuras
//   node estudio.js --estudio=bue-mia   -> hoja "BUE-MIA" (BUE<->MIA)
//
// Flags: --prueba (3 fechas por ruta, CSV en output/prueba/, SIN Sheets),
//        --ventanas=1,15,60 (anticipaciones a relevar).
//
// Se escribe a medida que avanza: después de CADA ruta/fecha va al CSV y a
// la hoja, así un corte a mitad de corrida no pierde el día entero.
// "Historico" está congelada: acá no se la lee ni se la escribe.

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const gf = require("./lib/google-flights");
const { fila, appendCsv, prepararHoja, appendHoja, subirFrecuencias } = require("./lib/salida");
const { scrapeGol } = require("./scrapers/gol");
const { scrapeLaser, FAMILIAS: FAMILIAS_LASER } = require("./scrapers/laser");

const ESTUDIOS = {
  "ccs-mia": {
    hoja: "CCS-MIA",
    csv: "estudio_ccs_mia.csv",
    rutas: ["CCS-MIA", "MIA-CCS"],
    // Orden de las filas dentro de cada ruta/fecha.
    fuentes: ["laser", "american", "copa", "avianca"],
    // Avianca: ¿Google muestra familias de tarifa? Si las muestra, una fila
    // por familia. (Verificado 2026-10-03: para los vuelos solo de Avianca
    // Google responde "No encontramos opciones de reserva".)
    familiasGoogleAvianca: true,
  },
  "eze-ccs": {
    hoja: "EZE-CCS",
    csv: "estudio_eze_ccs.csv",
    rutas: ["EZE-CCS", "CCS-EZE"],
    fuentes: ["avianca", "gol", "copa", "latam"],
    frecuenciasFuturas: true,
  },
  "bue-mia": {
    hoja: "BUE-MIA",
    csv: "estudio_bue_mia.csv",
    rutas: ["BUE-MIA", "MIA-BUE"],
    fuentes: ["copa", "latam"],
    escalas: 1, // solo itinerarios con 1 escala (Copa vía PTY, LATAM vía LIM/GRU)
  },
};

const arg = (nombre) => process.argv.find((a) => a.startsWith(`--${nombre}=`))?.slice(nombre.length + 3);
const PRUEBA = process.argv.includes("--prueba");
const ESTUDIO_ID = arg("estudio");
const VENTANAS_ARG = arg("ventanas")?.split(",").map(Number);
// Ventanas de anticipación: día 1 a 30 + un extra a día 60 (31 fechas).
// Con --prueba, 3 fechas por ruta.
const VENTANAS =
  VENTANAS_ARG ?? (PRUEBA ? [1, 15, 60] : [...Array.from({ length: 30 }, (_, i) => i + 1), 60]);

const NOMBRES_FAMILIA_AMERICAN = ["Basic Economy", "Main Cabin", "Main Plus"]; // Business se ignora

function fechaDesdeHoy(dias) {
  const d = new Date();
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
}

// ── armado de filas ────────────────────────────────────────────────────────

const base = (ctx, aerolinea) => ({
  fecha_busqueda: ctx.fechaBusqueda,
  ruta: ctx.ruta.replace("-", "_"),
  fecha_vuelo: ctx.fechaVuelo,
  dias_anticipacion: ctx.dias,
  aerolinea,
});

const detalle = (v) => ({
  hora_salida: v.hora_salida,
  hora_llegada: v.hora_llegada,
  escalas: v.escalas,
  aeropuertos_escala: v.aeropuertos_escala,
  duracion_total_min: v.duracion_total_min,
  conexion_min: v.conexion_min,
  horas_vuelo_min: v.horas_vuelo_min,
  operador: v.operador,
});

const filaError = (ctx, aerolinea, mensaje, fuente) =>
  fila({ ...base(ctx, aerolinea), fuente, nota: `ERROR: ${mensaje}` });

// Si quedó en la página de reserva, vuelve a la lista de búsqueda.
async function asegurarBusqueda(ctx) {
  if (ctx.page.url().includes("/travel/flights/search")) return;
  await gf.pausa();
  await gf.volverABusqueda(ctx.page, ctx.url);
}

// ── reintentos de Google Flights ───────────────────────────────────────────
//
// Entre el 3% y el 31% de las búsquedas venían con la lista vacía (Google
// frena de a ratos). Cada búsqueda y cada página de reserva se intenta hasta
// 3 veces con 60 s entre intentos; si fallan 3 búsquedas seguidas (contando
// intentos, en toda la corrida) se pausa 5 min. Lo que queda con error se
// repite una vez al final de la corrida (ver main).

const INTENTOS_GF = 3;
const ESPERA_REINTENTO_MS = 60_000;
const RACHA_MAX = 3;
const PAUSA_RACHA_MS = 5 * 60_000;
let rachaFallasBusqueda = 0;

// Carga la lista de vuelos de ctx.url en ctx.vuelos (y las frecuencias si
// el estudio las pide). Deja ctx.intentosGF y, si no hubo caso, ctx.gfError.
async function buscarEnGoogle(ctx, { conFrecuencias }) {
  for (let n = 1; n <= INTENTOS_GF; n++) {
    ctx.intentosGF++;
    try {
      await gf.irABusqueda(ctx.page, ctx.url);
      if (conFrecuencias) {
        // Frecuencias: la lista tal como carga, sin expandir.
        const visibles = await gf.extraerVuelos(ctx.page);
        ctx.frecuencias = visibles.map((v) => ({
          fecha_busqueda: ctx.fechaBusqueda,
          ruta: ctx.ruta,
          fecha_vuelo: ctx.fechaVuelo,
          aerolinea: v.aerolinea,
          hora_salida: v.hora_salida,
          hora_llegada: v.hora_llegada,
          escalas: v.escalas,
          precio_gf: v.precio_gf,
          moneda: "USD",
          fuente: "Google Flights",
        }));
        console.log(`  Frecuencias: ${ctx.frecuencias.length} vuelo(s) visibles.`);
      }
      await gf.expandirLista(ctx.page);
      ctx.vuelos = await gf.extraerVuelos(ctx.page);
      console.log(`  ${ctx.vuelos.length} vuelo(s) en la lista completa.`);
      if (!ctx.vuelos.length) throw new Error("la lista de vuelos de Google Flights vino vacía");
      rachaFallasBusqueda = 0;
      ctx.gfError = null;
      return;
    } catch (err) {
      ctx.gfError = err.message.split("\n")[0];
      ctx.frecuencias = [];
      rachaFallasBusqueda++;
      console.log(`  FALLÓ Google Flights (intento ${n}/${INTENTOS_GF}): ${ctx.gfError}`);
      if (rachaFallasBusqueda >= RACHA_MAX) {
        console.log(`  ${rachaFallasBusqueda} búsquedas seguidas fallidas: pausa de ${PAUSA_RACHA_MS / 60_000} min.`);
        await gf.sleep(PAUSA_RACHA_MS);
        rachaFallasBusqueda = 0;
      } else if (n < INTENTOS_GF) {
        await gf.sleep(ESPERA_REINTENTO_MS);
      }
    }
  }
}

// leerOpcionesDeReserva con reintentos. En los reintentos recarga la
// búsqueda (si el vuelo no estaba en la lista, volver "atrás" no alcanza).
// Devuelve el resultado con `intentos`; si fallan todos, el error lleva
// `err.intentos`.
async function reservaConReintentos(ctx, masterLabel) {
  for (let n = 1; ; n++) {
    try {
      if (n === 1) await asegurarBusqueda(ctx);
      else {
        await gf.irABusqueda(ctx.page, ctx.url);
        await gf.expandirLista(ctx.page);
      }
      await gf.pausa();
      const r = await gf.leerOpcionesDeReserva(ctx.page, masterLabel);
      return { ...r, intentos: n };
    } catch (err) {
      console.log(`    página de reserva: falló (intento ${n}/${INTENTOS_GF}): ${err.message.split("\n")[0]}`);
      if (n >= INTENTOS_GF) {
        err.intentos = n;
        throw err;
      }
      await gf.sleep(ESPERA_REINTENTO_MS);
    }
  }
}

// Texto para la nota: cuántos intentos llevó (solo si fue más de uno).
function notaIntentos(ctx, intentosReserva = 1) {
  return [
    ctx.intentosGF > 1 ? `búsqueda GF: ${ctx.intentosGF} intentos` : "",
    intentosReserva > 1 ? `página de reserva: ${intentosReserva} intentos` : "",
  ].filter(Boolean).join(", ");
}

const unirNotas = (...partes) => partes.filter(Boolean).join(" | ");

// ── fuente: Laser (sitio, HTTP) ────────────────────────────────────────────

async function filasLaser(ctx) {
  const [origen, destino] = ctx.ruta.split("-");
  const r = await scrapeLaser({ origen, destino, fechaVuelo: ctx.fechaVuelo, tramoId: ctx.ruta });
  const b = base(ctx, "laser");
  if (!r.ok) return [filaError(ctx, "laser", r.error, "sitio_aerolinea")];
  if (!r.familias.length) {
    // Sin vuelo ese día: las 3 familias van igual, no disponibles.
    return FAMILIAS_LASER.map((f) =>
      fila({ ...b, tarifa: f, moneda: "USD", disponible: "no", fuente: "sitio_aerolinea", nota: r.nota })
    );
  }
  return r.familias.map((f) =>
    fila({
      ...b,
      tarifa: f.familia,
      // precio = base + cargos de aerolínea (sin tasas de gobierno);
      // total_con_tasas = average_amount del sitio.
      precio: f.precio,
      moneda: "USD",
      incluye_tasas: f.disponible ? "no" : "",
      total_con_tasas: f.total_con_tasas,
      disponible: f.disponible ? "si" : "no",
      hora_salida: f.hora_salida,
      hora_llegada: f.hora_llegada,
      escalas: f.escalas,
      aeropuertos_escala: f.escalas === 0 ? "" : null,
      duracion_total_min: f.duracion_total_min,
      conexion_min: f.escalas === 0 ? 0 : null,
      horas_vuelo_min: f.escalas === 0 ? f.duracion_total_min : null,
      operador: f.operador,
      numero_vuelo: f.numero_vuelo,
      fuente: "sitio_aerolinea",
      nota: f.disponible ? f.nota : f.nota ?? "agotada (rbd.posting = 0)",
    })
  );
}

// ── fuente: Avianca (Google Flights) ───────────────────────────────────────
//
// 2026-10-03: el calendario de precios del sitio (airmkt/api/pricing/calendar)
// NO es un precio en vivo: EZE->CCS 10/11 daba USD 1.223 contra 1.843 en
// Google para el mismo vuelo (y COP 4.046.400 contra 4.768.900 en la página de
// reservas). La fuente real (apibooking.avianca.com/v2/search/air-bounds)
// está detrás del WAF Imperva y responde 403 "WAF_403 / errorCode 15" desde
// la home, desde el propio dominio de la API y con las cookies de Imperva ya
// cargadas; booking.avianca.com como página queda en el desafío de
// Incapsula. Se documentó y no se insiste con evasión. Avianca pasa a Google
// Flights: precio de lista del vuelo SOLO de Avianca más barato. Para estos
// vuelos Google responde "No encontramos opciones de reserva" (Avianca no
// vende por Google), así que el precio de lista puede ser de una agencia.

async function filasAvianca(ctx) {
  const b = { ...base(ctx, "avianca"), moneda: "USD", fuente: "google_flights" };
  if (ctx.gfError) return [fila({ ...b, nota: unirNotas(`ERROR: ${ctx.gfError}`, notaIntentos(ctx)) })];
  const vuelo = gf.vuelosPropios(ctx.vuelos, "avianca")[0];
  if (!vuelo) {
    return [fila({ ...b, disponible: "no", nota: unirNotas("Google Flights no muestra un vuelo solo de Avianca con precio", notaIntentos(ctx)) })];
  }
  const filas = [
    fila({
      ...b,
      precio: vuelo.precio_gf,
      incluye_tasas: "si",
      total_con_tasas: vuelo.precio_gf,
      disponible: "si",
      ...detalle(vuelo),
      nota: "precio de lista de Google Flights del vuelo solo de Avianca más barato (Avianca no figura como vendedor en Google)",
    }),
  ];

  // ¿Google muestra familias de tarifa de Avianca? Si sí, una fila por familia.
  let intentosReserva = 1;
  if (ctx.estudio.familiasGoogleAvianca) {
    try {
      const { vendedores, sinOpciones, intentos } = await reservaConReintentos(ctx, vuelo.masterLabel);
      intentosReserva = intentos;
      const propia = vendedores.find((v) => v.esAerolinea && gf.AEROLINEAS.avianca.vendedor.test(v.nombre));
      if (propia?.familias.length) {
        for (const f of propia.familias) {
          filas.push(
            fila({
              ...b,
              tarifa: f.nombre,
              precio: f.precio,
              incluye_tasas: "si",
              total_con_tasas: f.precio,
              disponible: "si",
              ...detalle(vuelo),
              nota: "familia de tarifa de Avianca según Google Flights",
            })
          );
        }
      } else {
        filas[0].nota += sinOpciones
          ? " | Google no ofrece opciones de reserva de Avianca (sin familias)"
          : " | Google no desglosa familias de Avianca";
      }
    } catch (err) {
      intentosReserva = err.intentos ?? 1;
      filas[0].nota += ` | no se pudo consultar familias en Google: ${err.message.split("\n")[0]}`;
    }
  }
  const nIntentos = notaIntentos(ctx, intentosReserva);
  for (const f of filas) f.nota = unirNotas(f.nota, nIntentos);
  return filas;
}

// ── fuente: Gol (precio del sitio; escalas y duraciones de GF) ─────────────

async function filasGol(ctx) {
  const [origen, destino] = ctx.ruta.split("-");
  const r = await scrapeGol({ origen, destino, fechaVuelo: ctx.fechaVuelo, tramoId: ctx.ruta });
  if (!r.ok) return [filaError(ctx, "gol", r.error, "sitio_aerolinea")];

  // Escalas y duraciones: itinerario de Gol SOLA en Google Flights con
  // menos escalas (nunca uno combinado con otra aerolínea); a igual
  // cantidad, menor duración total; luego el más barato.
  let vuelo = null;
  let notaGF;
  if (ctx.gfError) notaGF = `escalas y duraciones vacías: Google Flights falló (${ctx.gfError})`;
  else {
    vuelo =
      gf.vuelosPropios(ctx.vuelos, "gol").sort(
        (x, y) =>
          x.escalas - y.escalas ||
          (x.duracion_total_min ?? Infinity) - (y.duracion_total_min ?? Infinity) ||
          x.precio_gf - y.precio_gf
      )[0] ?? null;
    notaGF = vuelo
      ? `itinerario GF con menos escalas (solo Gol, desempate por menor duración; US$ ${vuelo.precio_gf} en Google)`
      : "escalas y duraciones vacías: Google Flights no muestra un vuelo solo de Gol con precio";
  }
  return [
    fila({
      ...base(ctx, "gol"),
      precio: r.tarifa,
      moneda: r.moneda ?? "USD",
      // El calendario de precios no dice si incluye tasas: no verificado.
      disponible: r.tarifa != null ? "si" : "no",
      ...(vuelo ? detalle(vuelo) : {}),
      fuente: "sitio_aerolinea",
      nota: unirNotas(r.nota, notaGF, notaIntentos(ctx)),
    }),
  ];
}

// ── fuente: Google Flights (Copa, LATAM, American) ─────────────────────────

async function filasGoogle(ctx, id) {
  const cfg = gf.AEROLINEAS[id];
  const b = { ...base(ctx, id), moneda: "USD", fuente: "google_flights" };
  if (ctx.gfError) return [fila({ ...b, nota: unirNotas(`ERROR: ${ctx.gfError}`, notaIntentos(ctx)) })];

  const { escalas } = ctx.estudio;
  const candidatos = gf.vuelosPropios(ctx.vuelos, id, escalas ?? null).slice(0, id === "american" ? 3 : 2);
  if (!candidatos.length) {
    return [
      fila({
        ...b,
        disponible: "no",
        nota: unirNotas(
          `${cfg.nombre} no tiene vuelos propios con precio en Google Flights` + (escalas != null ? ` (con ${escalas} escala)` : ""),
          notaIntentos(ctx)
        ),
      }),
    ];
  }

  // Precio de la PROPIA aerolínea: se abre la reserva de los vuelos más
  // baratos de la lista (el precio de la lista puede ser de una agencia o
  // de una socia). American: el primer vuelo donde American vende, con sus
  // familias. Copa/LATAM: el menor precio directo entre 2 candidatos.
  const errores = [];
  const otros = new Set();
  let mejor = null;
  let intentosReserva = 1; // el máximo entre los candidatos consultados
  for (const c of candidatos) {
    try {
      const { vendedores, intentos } = await reservaConReintentos(ctx, c.masterLabel);
      intentosReserva = Math.max(intentosReserva, intentos);
      const propia = vendedores.find((v) => v.esAerolinea && cfg.vendedor.test(v.nombre) && v.precio != null);
      vendedores.filter((v) => v !== propia).forEach((v) => otros.add(v.nombre));
      if (propia && (!mejor || propia.precio < mejor.propia.precio)) mejor = { propia, vuelo: c };
      if (propia && id === "american") break;
    } catch (err) {
      intentosReserva = Math.max(intentosReserva, err.intentos ?? 1);
      errores.push(err.message.split("\n")[0]);
    }
  }
  const nIntentos = notaIntentos(ctx, intentosReserva);

  if (!mejor) {
    if (errores.length === candidatos.length) {
      return [fila({ ...b, nota: unirNotas(`ERROR: no cargó ninguna página de reserva: ${errores[0]}`, nIntentos) })];
    }
    return [
      fila({
        ...b,
        disponible: "no",
        nota: unirNotas(
          `${cfg.nombre} no aparece como vendedor en sus ${candidatos.length} vuelo(s) más barato(s)` +
            (otros.size ? ` (vendían: ${[...otros].join(", ")})` : ""),
          nIntentos
        ),
      }),
    ];
  }

  const { propia, vuelo } = mejor;
  const comun = { ...b, moneda: "USD", incluye_tasas: "si", ...detalle(vuelo) };
  const notaErr = errores.length ? `${errores.length} de ${candidatos.length} página(s) de reserva fallaron: ${errores[0]}` : "";

  if (id === "american" && propia.familias.length) {
    return familiasAmerican(propia).map(({ nombre, f }) =>
      f
        ? fila({ ...comun, tarifa: nombre, precio: f.precio, total_con_tasas: f.precio, disponible: "si", nota: unirNotas(notaErr, nIntentos) })
        : fila({
            ...comun,
            tarifa: nombre,
            incluye_tasas: "",
            disponible: "no",
            nota: unirNotas("Google no ofrece esta familia en este vuelo", nIntentos),
          })
    );
  }
  return [
    fila({
      ...comun,
      precio: propia.precio,
      total_con_tasas: propia.precio,
      disponible: "si",
      nota: unirNotas(
        id === "american" ? "Google no desglosa familias de tarifa en este vuelo" : "",
        propia.desde ? "precio 'desde' (mínimo de varias clases)" : "",
        notaErr,
        nIntentos
      ),
    }),
  ];
}

// Las 3 familias de American (Business ignorada), en orden fijo.
function familiasAmerican(propia) {
  return NOMBRES_FAMILIA_AMERICAN.map((nombre) => ({
    nombre,
    f: propia.familias.find((x) => x.nombre.toLowerCase() === nombre.toLowerCase()),
  }));
}

const FUENTES = {
  laser: (ctx) => filasLaser(ctx),
  avianca: (ctx) => filasAvianca(ctx),
  gol: (ctx) => filasGol(ctx),
  american: (ctx) => filasGoogle(ctx, "american"),
  copa: (ctx) => filasGoogle(ctx, "copa"),
  latam: (ctx) => filasGoogle(ctx, "latam"),
};
const FUENTE_DE_ERROR = { laser: "sitio_aerolinea", gol: "sitio_aerolinea" };

// ── corrida ────────────────────────────────────────────────────────────────

// [2026-12-03] GitHub Actions cancela el job a los 345 min (timeout-minutes) y
// lo que esperaba la repetición final se perdía. El script se corta solo antes:
// después de TOPE_RELEVAR_MIN no empieza rutas/fechas nuevas y después de
// TOPE_REPETIR_MIN no repite; las filas con error se guardan como estén.
const TOPE_RELEVAR_MIN = Number(process.env.TOPE_RELEVAR_MIN ?? 285);
const TOPE_REPETIR_MIN = Number(process.env.TOPE_REPETIR_MIN ?? 305);

// Fuentes que necesitan la lista de Google Flights (Laser va directo al sitio;
// Gol saca de Google escalas y duraciones).
const USA_GOOGLE = (fuente) => fuente !== "laser";

// Releva una ruta/fecha. `opciones` se usa al repetir al final de la corrida:
// solo las `fuentes` que fallaron, la misma fecha de vuelo, y los intentos de
// búsqueda que ya se llevaban (para que la nota cuente el total).
async function relevarRutaFecha(browser, estudio, ruta, dias, fechaBusqueda, tiemposFuente, opciones = {}) {
  const fuentes = opciones.fuentes ?? estudio.fuentes;
  const fechaVuelo = opciones.fechaVuelo ?? fechaDesdeHoy(dias);
  const url = gf.urlParaFecha(ruta, fechaVuelo);
  const ctx = {
    estudio, ruta, dias, fechaVuelo, fechaBusqueda, url, page: null, vuelos: [], gfError: null, frecuencias: [],
    intentosGF: opciones.intentosGF ?? 0,
  };
  ctx.page = await browser.newPage({ userAgent: gf.UA, viewport: { width: 1280, height: 900 } });
  const filas = [];
  try {
    if (fuentes.some(USA_GOOGLE)) {
      await buscarEnGoogle(ctx, { conFrecuencias: estudio.frecuenciasFuturas && (opciones.conFrecuencias ?? true) });
    }

    for (const fuente of fuentes) {
      const t0 = Date.now();
      try {
        const nuevas = await FUENTES[fuente](ctx);
        filas.push(...nuevas);
        for (const f of nuevas) {
          const precio = f.precio === "" ? "sin precio" : `${f.precio} ${f.moneda}`;
          console.log(
            `  ${fuente}${f.tarifa ? ` [${f.tarifa}]` : ""}: ${precio} — esc ${f.escalas === "" ? "?" : f.escalas}, ` +
              `${f.duracion_total_min === "" ? "?" : f.duracion_total_min + "min"}` +
              (f.nota ? ` — ${f.nota}` : "")
          );
        }
      } catch (err) {
        console.log(`  ${fuente}: FALLÓ — ${err.message.split("\n")[0]}`);
        filas.push(filaError(ctx, fuente, err.message.split("\n")[0], FUENTE_DE_ERROR[fuente] ?? "google_flights"));
      }
      tiemposFuente[fuente] = (tiemposFuente[fuente] ?? 0) + (Date.now() - t0);
    }
  } finally {
    await ctx.page.close();
  }
  return { filas, frecuencias: ctx.frecuencias, gfError: ctx.gfError, fechaVuelo, intentosGF: ctx.intentosGF };
}

const conError = (f) => String(f.nota).startsWith("ERROR");

// Fuentes (aerolinea = id de fuente) con alguna fila de error.
const fuentesConError = (filas) => [...new Set(filas.filter(conError).map((f) => f.aerolinea))];

async function main() {
  const estudio = ESTUDIOS[ESTUDIO_ID];
  if (!estudio) {
    console.error(`Uso: node estudio.js --estudio=${Object.keys(ESTUDIOS).join("|")} [--prueba] [--ventanas=1,15,60]`);
    process.exit(2);
  }
  const t0 = Date.now();
  const fechaBusqueda = new Date().toISOString().slice(0, 10);
  const outDir = path.join(__dirname, "output", PRUEBA ? "prueba" : "");
  fs.mkdirSync(outDir, { recursive: true });
  const csvPath = path.join(outDir, estudio.csv);
  console.log(
    `Estudio ${ESTUDIO_ID} — hoja "${estudio.hoja}" — rutas ${estudio.rutas.join(", ")} — ` +
      `ventanas ${VENTANAS.join(",")} — CSV ${csvPath}` +
      (PRUEBA ? " (--prueba: sin Sheets)" : "")
  );

  if (!PRUEBA) await prepararHoja(estudio.hoja);

  const todas = [];
  const frecuencias = [];
  const pendientes = []; // filas que Sheets no aceptó (se reintentan)
  const tiemposFuente = {};
  const duraciones = [];
  let fallasGF = 0;
  // Fuentes que quedaron con error, por ruta/fecha: se repiten una vez al
  // final. Sus filas se guardan recién después de la repetición (las de las
  // fuentes que salieron bien se guardan en el momento).
  const aRepetir = [];

  async function guardar(filas) {
    if (!filas.length) return;
    todas.push(...filas);
    appendCsv(csvPath, filas);
    if (PRUEBA) return;
    pendientes.push(...filas);
    try {
      const n = await appendHoja(estudio.hoja, pendientes);
      console.log(`  Sheets "${estudio.hoja}": ${n} fila(s) agregadas.`);
      pendientes.length = 0;
    } catch (err) {
      console.error(`  Sheets "${estudio.hoja}": error — ${err.message} (${pendientes.length} fila(s) pendientes)`);
    }
  }

  const pasaron = (minutos) => Date.now() - t0 >= minutos * 60_000;
  const sinRelevar = [];
  let sinRepetir = 0;

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== "false" });
  try {
    let primera = true;
    // Se alternan las rutas dentro de cada ventana: si falta tiempo, quedan
    // afuera las anticipaciones más largas y no una dirección entera.
    for (const dias of VENTANAS) {
      for (const ruta of estudio.rutas) {
        if (pasaron(TOPE_RELEVAR_MIN)) {
          sinRelevar.push(`${ruta} +${dias}d`);
          continue;
        }
        if (!primera) await gf.pausa();
        primera = false;
        console.log(`Relevando ${ruta} — ${fechaDesdeHoy(dias)} (+${dias}d)...`);
        const tRuta = Date.now();
        const res = await relevarRutaFecha(browser, estudio, ruta, dias, fechaBusqueda, tiemposFuente);
        duraciones.push(Date.now() - tRuta);
        console.log(`  (${((Date.now() - tRuta) / 1000).toFixed(0)}s con pausas)`);
        frecuencias.push(...res.frecuencias);

        const fallidas = fuentesConError(res.filas);
        if (fallidas.length) {
          console.log(`  Con error: ${fallidas.join(", ")} — se repite al final de la corrida.`);
          aRepetir.push({ ruta, dias, res, fallidas });
        }
        await guardar(res.filas.filter((f) => !fallidas.includes(f.aerolinea)));
      }
    }

    // Repetición única de lo que quedó con error. Se guarda lo que salga
    // (bien o con error): cada fuente queda una sola vez por ruta/fecha.
    if (aRepetir.length) console.log(`\nRepitiendo ${aRepetir.length} ruta/fecha(s) con error...`);
    for (const { ruta, dias, res, fallidas } of aRepetir) {
      if (pasaron(TOPE_REPETIR_MIN)) {
        const originales = res.filas.filter((f) => fallidas.includes(f.aerolinea));
        for (const f of originales) f.nota = unirNotas(f.nota, "sin repetir: tope de tiempo");
        sinRepetir++;
        await guardar(originales);
        continue;
      }
      await gf.pausa();
      console.log(`Repitiendo ${ruta} — ${res.fechaVuelo} (+${dias}d): ${fallidas.join(", ")}...`);
      const rep = await relevarRutaFecha(browser, estudio, ruta, dias, fechaBusqueda, tiemposFuente, {
        fuentes: fallidas,
        fechaVuelo: res.fechaVuelo,
        intentosGF: res.intentosGF,
        conFrecuencias: !res.frecuencias.length,
      });
      for (const f of rep.filas) f.nota = unirNotas(f.nota, "repetida al final de la corrida");
      frecuencias.push(...rep.frecuencias);
      if (fallidas.some(USA_GOOGLE) && rep.gfError) fallasGF++;
      await guardar(rep.filas);
    }
  } finally {
    await browser.close();
  }

  if (pendientes.length) {
    console.log(`\nReintentando ${pendientes.length} fila(s) pendientes de "${estudio.hoja}"...`);
    try {
      await appendHoja(estudio.hoja, pendientes);
      pendientes.length = 0;
    } catch (err) {
      console.error(`  sigue fallando: ${err.message}`);
    }
  }

  const conPrecio = todas.filter((f) => f.precio !== "").length;
  const errores = todas.filter((f) => String(f.nota).startsWith("ERROR")).length;
  console.log(
    `\n${todas.length} fila(s): ${conPrecio} con precio, ${todas.filter((f) => f.disponible === "no").length} no disponibles, ` +
      `${errores} con error. Ruta/fechas repetidas al final: ${aRepetir.length}. ` +
      `Búsquedas de Google Flights caídas después de repetir: ${fallasGF}.`
  );
  console.log(gf.resumenTiempos("Búsquedas GF", gf.tiempos.busqueda));
  console.log(gf.resumenTiempos("Opciones de reserva GF", gf.tiempos.reserva));
  for (const [f, ms] of Object.entries(tiemposFuente)) console.log(`Fuente ${f}: ${(ms / 60_000).toFixed(1)} min en total`);
  const prom = duraciones.reduce((a, b) => a + b, 0) / (duraciones.length || 1);
  console.log(
    `Por ruta/fecha: promedio ${(prom / 1000).toFixed(0)}s. TOTAL ${ESTUDIO_ID}: ${((Date.now() - t0) / 60_000).toFixed(1)} min ` +
      `(${duraciones.length} ruta/fecha).`
  );

  if (sinRelevar.length || sinRepetir) {
    console.log(
      `::warning::${ESTUDIO_ID} cortado por tiempo: ${sinRelevar.length} ruta/fecha(s) sin relevar, ` +
        `${sinRepetir} sin repetir.${sinRelevar.length ? ` Sin relevar: ${sinRelevar.join(", ")}` : ""}`
    );
    // Toma incompleta: el job tiene que quedar en rojo (el CSV se commitea igual).
    if (sinRelevar.length) process.exitCode = 1;
  }

  if (PRUEBA) {
    console.log("--prueba: no se sube a Google Sheets.");
    return;
  }

  // Frecuencias_Futuras (solo EZE-CCS): overwrite completo y de una vez.
  // Con 0 vuelos (todas las búsquedas caídas) no se toca, para no borrar la
  // foto anterior.
  if (estudio.frecuenciasFuturas) {
    if (sinRelevar.length) {
      console.warn("\nFrecuencias_Futuras: toma cortada por tiempo — no se reescribe la hoja.");
    } else if (frecuencias.length) {
      // Mismo orden de siempre en la hoja: por ruta (el sort es estable).
      frecuencias.sort((a, b) => estudio.rutas.indexOf(a.ruta) - estudio.rutas.indexOf(b.ruta));
      console.log(`\nSubiendo Frecuencias_Futuras (${frecuencias.length} vuelo(s))...`);
      await subirFrecuencias(frecuencias);
    } else console.warn("\nFrecuencias_Futuras: 0 vuelos relevados — no se reescribe la hoja.");
  }

  if (pendientes.length) {
    throw new Error(`${pendientes.length} fila(s) no se pudieron subir a "${estudio.hoja}" (están en ${csvPath})`);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
