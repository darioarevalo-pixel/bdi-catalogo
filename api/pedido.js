const crypto = require('crypto');
const FOTOS = require('./_fotos.js');
const MAIL = require('./_mail-pedido.js');
const MAIL_CARRITOS = require('./_mail-carritos.js');
const VIDEOS = require('./_videos.js');
const { kvGet } = require('./_kv');
const { usuarioValido } = require('./_auth');
const { claveDelPanelOk } = require('./_admin');

const KV_URL = process.env.KV_REST_API_URL || process.env.STORAGE_KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.STORAGE_KV_REST_API_TOKEN;
const GN_BASE = 'https://www.gestionnube.com/api/v1';

const TTL_SECONDS = 90 * 24 * 60 * 60; // 90 días: pasado ese plazo el link se borra solo.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  // `x-monitor-auth` lo manda el panel de WhatsApp del Monitor (`?panel=1`). Sin declararlo, el
  // navegador frena el preflight y el panel ve "no hay pedidos".
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password, x-monitor-auth',
};

// ---------------------------------------------------------------------------
// QUIÉN PUEDE VER UN PEDIDO
//
// Este archivo guarda el detalle de cada pedido mayorista: nombre, teléfono, qué
// compró y cuánto pagó. Hasta el 1-8-2026 no pedía NADA para leerlo, y el
// listado completo se bajaba con una sola consulta: comprobado contra producción,
// `GET /api/pedido?list=1` devolvía 104 pedidos con 94 teléfonos de clientes.
// Y como el número de pedido es el de Gestión Nube (29561, 29580, 29588…), ir de
// uno en uno tampoco costaba nada.
//
// Ahora hay tres puertas distintas, una por uso:
//   · El listado          → contraseña del panel (lo usa solo admin.html).
//   · Un pedido suelto    → la clave que viaja en el link (abajo).
//   · Guardar un pedido   → se puede escribir UNA vez por número; pisarlo pide
//                           la contraseña del panel.
//
// La clave del link se CALCULA a partir del número de pedido y un secreto del
// servidor; no se guarda en ningún lado. Eso tiene dos ventajas: vale igual para
// los pedidos viejos que ya están guardados (no hay que migrar nada), y si el
// almacenamiento se vacía las claves siguen siendo las mismas.
// ---------------------------------------------------------------------------
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// Cae a ADMIN_PASSWORD para no depender de cargar una variable nueva en Vercel.
// OJO: si algún día se cambia la contraseña del panel, cambian todas las claves
// y los links ya enviados dejan de abrir. Para evitarlo, cargar PEDIDO_SECRET
// (cualquier texto largo al azar) y no tocarla más.
const SECRETO_LINK = process.env.PEDIDO_SECRET || ADMIN_PASSWORD;

// ── La transición, para no romperle el link a nadie ─────────────────────────
//
// Los clientes que ya compraron tienen guardado (y reenviado por WhatsApp) un link
// SIN clave. Si de golpe dejaran de abrir, el lunes serían 96 personas escribiendo
// para preguntar qué pasó con su pedido.
//
// Cómo se distingue un pedido "de antes": los que se guardan A PARTIR de este
// cambio quedan marcados con `conClave`. El que no tiene la marca es de antes, y
// se le permite abrir sin clave. Se hace con una marca y NO comparando fechas
// porque por fecha siempre queda un borde mal: había un pedido hecho el mismo día
// del cambio que se habría roto al instante.
//
// Hasta cuándo dura: los pedidos se borran solos a los 90 días. El más nuevo de
// los "de antes" vence el 30-10-2026, así que el 31 ya no queda ninguno vivo. Por
// eso la puerta se cierra ese día: para entonces no rompe NINGÚN link, porque no
// queda ninguno que abrir. Se cierra sola, no hay que acordarse de apagar nada.
const FIN_TRANSICION = Date.parse('2026-10-31T00:00:00Z');

// Con el freno a probar claves (`claveDelPanelOk`, en `_admin.js`). Se pregunta una vez por
// request: cada pregunta es una ida al KV, y abajo se llama hasta tres veces.
/** 'celular', 'compu' o 'tablet' según el navegador. Los iPad nuevos se presentan como Mac: cuentan como compu. */
function aparatoDe(ua) {
  const s = String(ua || '');
  if (!s) return 'desconocido';
  if (/iPad|Tablet|PlayBook|Silk|Android(?!.*Mobi)/i.test(s)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android/i.test(s)) return 'celular';
  return 'compu';
}

function esAdmin(req) {
  if (!req._esAdmin) req._esAdmin = claveDelPanelOk(req);
  return req._esAdmin;
}

/** La clave del link de un pedido, o null si el servidor no tiene secreto cargado. */
function claveDe(id) {
  if (!SECRETO_LINK) return null;
  return crypto.createHmac('sha256', SECRETO_LINK).update('pedido:' + String(id)).digest('hex').slice(0, 12);
}

/** Comparación en tiempo constante: no le cuenta al de afuera cuántos caracteres acertó. */
function claveOk(id, k) {
  const esperada = claveDe(id);
  if (!esperada || !k) return false;
  const a = Buffer.from(String(k)), b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** ¿Es un pedido de los de antes del cambio (sin la marca), y la ventana sigue abierta? */
function esLinkViejoTolerado(pedido) {
  if (Date.now() >= FIN_TRANSICION) return false;
  return !(pedido && pedido.conClave);
}

// ---------------------------------------------------------------------------
// LOS FALTANTES (qué se le cayó del carrito por stock)
//
// El catálogo verifica el stock recién al confirmar. Lo que no alcanza se le
// borra del carrito al cliente y hasta ahora moría ahí: el pedido que llegaba
// no tenía ninguna marca de que había pedido más. Ahora el navegador manda esa
// lista pegada al pedido, y el panel la muestra.
//
// Dos recaudos, porque este POST no pide contraseña (lo hace el navegador del
// cliente): se recorta a lo que se va a mostrar y nada más —campo por campo, sin
// copiar el objeto entero— y se le pone un tope de renglones. Y no se le
// devuelve a quien abre el pedido con el link: es información nuestra, no del
// cliente, y en la página del pedido no pinta nada.
// ---------------------------------------------------------------------------
const MAX_FALTANTES = 100;

function limpiarFaltantes(lista) {
  if (!Array.isArray(lista)) return [];
  const texto = (v, max) => String(v == null ? '' : v).slice(0, max);
  const entero = (v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 999999) : 0;
  };
  return lista.slice(0, MAX_FALTANTES).map(f => ({
    nombre: texto(f && f.nombre, 200),
    variante: texto(f && f.variante, 120),
    pedido: entero(f && f.pedido),
    disponible: entero(f && f.disponible),
    motivo: texto(f && f.motivo, 40),
  })).filter(f => f.nombre || f.variante);
}

/** El pedido tal como se le puede mostrar al cliente: sin los faltantes. */
function sinFaltantes(pedido) {
  if (!pedido || !pedido.faltantes) return pedido;
  const copia = Object.assign({}, pedido);
  delete copia.faltantes;
  return copia;
}

// ---------------------------------------------------------------------------
// LOS CARRITOS SIN TERMINAR
//
// Hasta el 13-10-2026 el carrito vivía solo en el navegador del cliente: si
// armaba un pedido y se iba sin confirmar, no nos enterábamos. Ahora el
// navegador nos manda una copia mientras lo arma (unos segundos después de cada
// cambio, no en cada toque) y el panel la muestra en "Sin terminar", con el
// nombre y el teléfono si llegó a escribirlos.
//
// Cada navegador tiene su número al azar (`cid`), así que un carrito solo lo
// pisa el mismo navegador que lo armó. Al confirmar, o si lo vacía, se borra.
// Si nadie lo toca, se borra solo a los 30 días.
//
// Como lo manda el navegador sin contraseña, se guarda campo por campo —nunca
// el objeto entero— y con topes de tamaño.
//
// Va adentro de este archivo y no en uno propio porque el plan de Vercel deja
// 12 rutas y ya están las 12 (ver la nota en _kv.js).
// ---------------------------------------------------------------------------
const CARRITO_TTL = 30 * 24 * 60 * 60;
const MAX_RENGLONES_CARRITO = 500;

/** Todo lo guardado bajo un patrón (`carrito:*`, `pedido:*`), ya leído. */
async function leerTodos(patron) {
  const keys = [];
  let cursor = '0';
  for (let i = 0; i < 20; i++) {
    const s = await kvCmd(['SCAN', cursor, 'MATCH', patron, 'COUNT', '200']);
    const r = s && s.result;
    if (!Array.isArray(r)) break;
    cursor = String(r[0]);
    if (Array.isArray(r[1])) keys.push(...r[1]);
    if (cursor === '0') break;
  }
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const m = await kvCmd(['MGET', ...keys.slice(i, i + 100)]);
    ((m && m.result) || []).forEach(v => {
      if (!v) return; // vencido entre el SCAN y el MGET
      try { out.push(JSON.parse(v)); } catch (e) { /* renglón roto: se saltea */ }
    });
  }
  return out;
}

// ── Lo que ve el panel de WhatsApp (`?panel=1`) ────────────────────────────
//
// Hoy y ayer, en día de Argentina: un pedido de la noche se atiende a la mañana.
// Los carritos van solo con teléfono (sin teléfono no hay a quién escribirle) y
// sin los de un número que después confirmó, con la misma regla del correo de
// las 20:00. Se recuerda 30 s: el panel pregunta cada pocos minutos y leer todos
// los pedidos es una vuelta larga al almacenamiento.
let panelCache = null; // { at, valor }

function desdeAyerArgentina(ahora) {
  const hoyAR = new Date(ahora - 3 * 3600 * 1000).toISOString().slice(0, 10);
  // 00:00 de Argentina = 03:00 UTC.
  return new Date(Date.parse(hoyAR + 'T03:00:00Z') - 24 * 3600 * 1000).toISOString();
}

// El link que recibió el cliente al confirmar (el mismo que arma index.html), para que el panel
// se lo pueda volver a pasar al que lo perdió (Darío, 26-10-2026).
const BASE_LINK = 'https://bdi-catalogo.vercel.app';
function linkDe(id) {
  if (id == null || id === '') return '';
  const k = claveDe(id);
  return BASE_LINK + '/pedido/' + encodeURIComponent(id) + (k ? '?k=' + k : '');
}

/** El link y el total de los pedidos de Logística (`ids` = números de GN). Los que no salieron del catálogo no vienen. */
async function linksDePedidos(ids) {
  const lista = [...new Set(ids.map(x => String(x).trim()).filter(x => /^\d{1,12}$/.test(x)))].slice(0, 100);
  if (!lista.length) return {};
  const m = await kvCmd(['MGET', ...lista.map(id => 'pedido:' + id)]);
  const out = {};
  ((m && m.result) || []).forEach((v, j) => {
    if (!v) return;
    let p;
    try { p = JSON.parse(v); } catch (e) { return; }
    out[lista[j]] = { link: linkDe(lista[j]), total: p.total || 0 };
  });
  return out;
}

const unidadesDe = (items) => (Array.isArray(items) ? items : []).reduce((s, i) => s + (Number(i && i.cantidad) || 0), 0);

async function pedidosParaElPanel() {
  const ahora = Date.now();
  if (panelCache && ahora - panelCache.at < 30000) return panelCache.valor;
  const desde = desdeAyerArgentina(ahora);
  const [todosCarritos, todosPedidos] = await Promise.all([leerTodos('carrito:*'), leerTodos('pedido:*')]);
  const pedidos = todosPedidos
    .filter(p => String(p.fecha || '') >= desde)
    .map(p => ({
      id: p.id != null ? p.id : null,
      fecha: p.fecha,
      cliente: p.cliente || '',
      telefono: p.telefono || '',
      total: p.total || 0,
      unidades: unidadesDe(p.items),
      link: linkDe(p.id),
    }))
    .sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  const digitos = t => String(t || '').replace(/\D/g, '').slice(-8);
  const confirmo = c => {
    const tel = digitos(c.telefono);
    return tel.length >= 8 && todosPedidos.some(p => digitos(p.telefono) === tel && String(p.fecha || '') >= String(c.creado || ''));
  };
  const carritos = todosCarritos
    .filter(c => c.telefono && String(c.actualizado || '') >= desde && !confirmo(c))
    .map(c => ({
      fecha: c.actualizado,
      cliente: c.cliente || c.codigoCliente || '',
      telefono: c.telefono,
      total: c.total || 0,
      unidades: unidadesDe(c.items),
    }))
    .sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  const valor = { ok: true, desde, pedidos, carritos };
  panelCache = { at: ahora, valor };
  return valor;
}

async function guardarCarrito(b, ua) {
  const cid = String(b.cid || '');
  if (!/^[a-z0-9]{16,40}$/.test(cid)) return { status: 400, body: { error: 'Carrito inválido' } };
  const key = 'carrito:' + cid;
  const texto = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const numero = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 1e10) : 0;
  };

  const items = (Array.isArray(b.items) ? b.items : []).slice(0, MAX_RENGLONES_CARRITO).map(i => ({
    nombre: texto(i && i.nombre, 200),
    variante: texto(i && i.variante, 120),
    cantidad: Math.round(numero(i && i.cantidad)),
    precio: numero(i && i.precio),
  })).filter(i => i.nombre && i.cantidad > 0);

  // Lo vació (o confirmó): ya no hay nada que mostrar.
  if (!items.length) {
    await kvCmd(['DEL', key]);
    return { body: { ok: true, borrado: true } };
  }

  // Si vuelve otro día, el formulario arranca vacío: no perder el nombre y el
  // teléfono que ya había escrito la vez anterior.
  let antes = null;
  try {
    const a = await kvCmd(['GET', key]);
    antes = a && a.result ? JSON.parse(a.result) : null;
  } catch (e) { /* sin lo anterior, se guarda lo de ahora */ }

  const ahora = new Date().toISOString();
  const carrito = {
    cid,
    creado: (antes && antes.creado) || ahora,
    actualizado: ahora,
    cliente: texto(b.cliente, 120) || (antes && antes.cliente) || '',
    telefono: texto(b.telefono, 40) || (antes && antes.telefono) || '',
    email: texto(b.email, 160) || (antes && antes.email) || '',
    pago: texto(b.pago, 60),
    entrega: texto(b.entrega, 60),
    codigo: texto(b.codigo, 40),
    codigoCliente: texto(b.codigoCliente, 120),
    llegoADatos: !!b.llegoADatos || !!(antes && antes.llegoADatos),
    // Desde qué aparato lo está armando (el último con el que lo tocó). Desde el 6-11-2026.
    aparato: aparatoDe(ua),
    items,
    unidades: items.reduce((s, i) => s + i.cantidad, 0),
    total: Math.round(items.reduce((s, i) => s + i.cantidad * i.precio, 0)),
  };
  await kvCmd(['SET', key, JSON.stringify(carrito), 'EX', String(CARRITO_TTL)]);
  return { body: { ok: true } };
}

// Normaliza el id para que la clave en KV sea siempre segura.
function clave(id) {
  return 'pedido:' + String(id).replace(/[^a-zA-Z0-9_-]/g, '');
}

async function kvCmd(cmd) {
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  return r.json();
}

// Lee de Gestión Nube (mismo token que api/proxy). Devuelve null si falla.
async function gnGet(path) {
  const token = process.env.GESTIONNUBE_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch(GN_BASE + path, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// LA FOTO DE UN PRODUCTO QUE SE AGREGÓ DESPUÉS
//
// El link del pedido se puede reusar: se agregan renglones a la venta en Gestión
// Nube y al abrirlo con ?refresh=1 aparecen. Pero salían SIN FOTO, porque la
// única fuente de fotos era el pedido guardado —lo que el cliente había puesto
// en el carrito— y un producto que nunca estuvo en ese carrito no figuraba.
//
// Ahora se busca en tres escalones, del más barato al más caro:
//   1. Por producto + variante, como antes (el mismo renglón de siempre).
//   2. Por producto solo: si le agregaron OTRO color de algo que ya estaba,
//      sirve la misma foto y no cuesta una consulta.
//   3. Recién ahí se le pregunta a Gestión Nube, de a uno.
//
// El escalón 3 tiene freno doble —tope de productos y reloj— porque esta función
// corre con 10 segundos de techo (vercel.json) y Gestión Nube corta si se le va
// muy rápido. Lo que se trae queda GUARDADO en el pedido, así que el costo se
// paga una sola vez por producto: si en un refresco quedan fotos afuera, el
// siguiente las completa sin repetir las que ya tiene.
// ---------------------------------------------------------------------------
const MAX_PAGINAS_CATALOGO = 5;    // el catálogo son 2 páginas; 5 es un tope de seguridad
const PRESUPUESTO_FOTOS_MS = 6000; // reloj: esta función tiene 10 s de techo (vercel.json)

// La versión de la regla con la que se resolvieron las fotos de un pedido.
// Sirve para volver a resolverlas cuando la regla cambia: un pedido guardado con
// una versión vieja se re-hace solo la próxima vez que se abre el link, sin que
// haya que tocar nada a mano.
//   v1 (no marcada) → Gestión Nube primero. Traía fotos equivocadas.
//   v2              → Tienda Nube primero, Gestión Nube de respaldo.
const FOTOS_VERSION = 2;

/**
 * Baja las dos fuentes de fotos, las mismas que mira el navegador del cliente.
 *
 * Las dos salen por nuestro propio dominio y no derecho a Gestión Nube o Tienda
 * Nube: son las URLs que ya pide el catálogo, así que están guardadas en el CDN
 * y las mantiene calientes el robot de warming. Medido el 25-ago-2026:
 * el catálogo 0,65 s (2 páginas, 1,1 MB) y el mapa de Tienda Nube 0,26 s
 * (367 KB) — contra un techo de 10 s. Y no gastan del cupo de Gestión Nube,
 * que es el recurso escaso (60 consultas por minuto para toda la cuenta).
 */
async function traerFuentesDeFotos(host, pids) {
  const buscados = new Set(pids.map(String));
  const productos = {};
  let mapaTN = {}, tnOk = false;
  if (!host || !buscados.size) return { productos, mapaTN, tnOk };

  // ⏱️ Cada consulta lleva su propio cronómetro, además del presupuesto total.
  //
  // Medido justo después de un deploy, con las copias del CDN recién vaciadas:
  // el mapa de Tienda Nube 5,1 s y el catálogo 2,0 s. Siete segundos, contra un
  // techo de 10 para toda la función y con la venta ya leída antes. Sin corte
  // por consulta, una sola fuente fría se come el presupuesto entero y el link
  // del pedido muere por tiempo justo después de cada publicación —que es
  // exactamente cuando más se lo mira.
  const hasta = Date.now() + PRESUPUESTO_FOTOS_MS;
  const queda = () => hasta - Date.now();
  const traer = async (url) => {
    const ms = queda();
    if (ms <= 200) return null; // ya no hay tiempo: mejor no empezar
    const corte = new AbortController();
    const reloj = setTimeout(() => corte.abort(), ms);
    try {
      const r = await fetch(url, { signal: corte.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) { return null; } finally { clearTimeout(reloj); }
  };

  // El catálogo va PRIMERO aunque Tienda Nube sea la fuente que manda: sin los
  // productos de Gestión Nube no hay contra qué cruzar, así que si el tiempo
  // alcanza para una sola, tiene que ser esta.
  // La URL es idéntica a la de index.html y a la del robot de warming: si un
  // solo parámetro cambia, es OTRA copia y el CDN no la tiene.
  const qs = 'per_page=200&include_stock=1&include_images=1&include_variants=1';
  let ultima = MAX_PAGINAS_CATALOGO;
  for (let page = 1; page <= Math.min(ultima, MAX_PAGINAS_CATALOGO); page++) {
    const data = await traer(`https://${host}/api/proxy?_path=` +
      encodeURIComponent('/productos/obtener') + `&${qs}&page=${page}`);
    if (!data) break;
    const meta = data && data.meta;
    if (page === 1 && meta) {
      const n = parseInt(meta.last_page || meta.total_pages, 10);
      if (n > 0) ultima = n;
    }
    const lista = Array.isArray(data) ? data : ((data && data.data) || []);
    for (const prod of lista) {
      const pid = String(prod.id);
      if (buscados.has(pid)) productos[pid] = prod;
    }
    // Si ya están todos, no se bajan las páginas que faltan.
    if (buscados.size === Object.keys(productos).length) break;
  }

  const dTN = await traer(`https://${host}/api/tiendanube`);
  if (dTN) { mapaTN = FOTOS.armarMapaTN(dTN); tnOk = true; }

  return { productos, mapaTN, tnOk };
}

// El pedido nacido en el ERP (`erp: true`), con la misma forma que la venta de GN.
async function erpGet(numero) {
  const llave = process.env.ERP_LLAVE_CATALOGO;
  if (!llave) return null;
  try {
    const r = await fetch((process.env.ERP_URL || 'https://erp.arebensrl.com') + '/api/v1/pedidos/' + encodeURIComponent(numero), {
      headers: { Authorization: 'Bearer ' + llave },
    });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

// Relee la venta desde GN y devuelve el pedido actualizado (o null si no se pudo).
// Conserva los datos del cliente del snapshot (GN no los guarda igual) y reusa
// la foto de cada ítem por (nombre|variante). El N° del pedido = number de GN;
// el endpoint /ventas/<id> usa el id INTERNO, así que primero lo buscamos por número.
async function refrescarDesdeGN(numero, snap, host) {
  let gnId = snap && snap.gnId;
  if (!gnId && !(snap && snap.erp)) {
    const busq = await gnGet('/ventas?q=' + encodeURIComponent(numero));
    const lista = (busq && busq.data) || [];
    const match = lista.find(v => String(v.number) === String(numero));
    if (!match) return null;
    gnId = match.id;
  }
  const venta = snap && snap.erp ? await erpGet(numero) : await gnGet('/ventas/' + gnId);
  // Sin venta, sin renglones, o venta vacía → NO actualizamos (evita pisar la
  // foto buena con un pedido en blanco si la venta se borró o quedó sin ítems).
  if (!venta || !Array.isArray(venta.items) || venta.items.length === 0) return null;

  // Fotos que ya teníamos, indexadas de tres formas: por id de producto (lo más
  // confiable, pero los pedidos viejos no lo guardan), por producto+variante y
  // por producto solo.
  const imgPorPid = {}, imgPrev = {}, imgPorNombre = {};
  ((snap && snap.items) || []).forEach(i => {
    if (!i.img) return;
    if (i.pid) imgPorPid[i.pid] = i.img;
    imgPrev[(i.nombre || '') + '|' + (i.variante || '')] = i.img;
    if (!imgPorNombre[i.nombre || '']) imgPorNombre[i.nombre || ''] = i.img;
  });

  let fotosV = (snap && snap.fotosV) || 0;

  const items = venta.items.map(it => {
    const nombre = it.product_name || (it.product && it.product.name) || '';
    const variante = it.size || (it.size_info && it.size_info.name) || '';
    const pid = it.product_id || (it.product && it.product.id) || null;
    return {
      nombre,
      variante,
      sizeId: it.size_id || (it.size_info && it.size_info.id) || null,
      cantidad: it.quantity || 0,
      precio: it.unit_price || 0,
      // `pid` se guarda para que el próximo refresco cruce por id y no por
      // nombre: si en GN le corrigen el nombre al producto, por nombre se
      // perdía la foto y había que ir a buscarla de nuevo.
      pid,
      img: (pid && imgPorPid[pid]) || imgPrev[nombre + '|' + variante] || imgPorNombre[nombre] || '',
    };
  });

  // ¿Hay que salir a buscar fotos? Sí cuando falta alguna, y también cuando el
  // pedido se guardó con una versión vieja de la regla: así el que quedó con las
  // fotos equivocadas de Gestión Nube se arregla solo al abrirlo, sin tener que
  // ir a corregirlo a mano.
  const faltaAlguna = items.some(i => !i.img && i.pid);
  const reglaVieja = (snap && snap.fotosV) !== FOTOS_VERSION;
  if (faltaAlguna || reglaVieja) {
    try {
      const pids = [...new Set(items.filter(i => i.pid).map(i => i.pid))];
      const { productos, mapaTN, tnOk } = await traerFuentesDeFotos(host, pids);
      const buscarTN = FOTOS.crearBuscadorTN(mapaTN);
      items.forEach(i => {
        const prod = productos[String(i.pid)];
        if (!prod) return;
        const r = FOTOS.fotoDeProducto(prod, i.variante, buscarTN);
        if (!r.url) return; // el producto ya no está: se conserva la que había
        // Sin Tienda Nube, lo único que se puede ofrecer es la foto de Gestión
        // Nube, que es justamente la que puede estar mal. Entonces se usa para
        // COMPLETAR un renglón sin foto, pero nunca para pisar una que ya está:
        // así una caída momentánea de Tienda Nube no empeora un pedido que hoy
        // se ve bien. La marca de versión tampoco se pone, así que el próximo
        // refresco vuelve a intentarlo con la fuente buena.
        if (!tnOk && i.img) return;
        i.img = r.url;
        i.imgDe = r.de;
      });
      // Se marca solo si Tienda Nube CONTESTÓ. Si estaba caída, las fotos que
      // se pusieron son las de Gestión Nube —el respaldo—, y marcar acá las
      // dejaría así para siempre: sin la marca, el próximo refresco vuelve a
      // intentar con la fuente buena.
      if (tnOk && Object.keys(productos).length) fotosV = FOTOS_VERSION;
    } catch (e) { /* sin fotos nuevas, pero el pedido se actualiza igual */ }
  }
  const subtotal = items.reduce((s, i) => s + (i.precio || 0) * (i.cantidad || 0), 0);
  // Total REAL de GN: respeta descuentos/ajustes cargados a nivel venta (el campo
  // `discount` de GN no baja los renglones, así que sumarlos ignoraría el descuento).
  // Fallback a la suma de renglones si GN no trae total_price.
  const total = (typeof venta.total_price === 'number' && venta.total_price > 0)
    ? Math.round(venta.total_price) : subtotal;

  // Merge: mantiene datos del cliente del snapshot; refresca ítems, subtotal y total.
  // El descuento/ajuste de GN se muestra por la diferencia subtotal - total (cupon: null).
  return Object.assign({}, snap, {
    ...(gnId ? { gnId } : {}),
    fotosV,
    items,
    subtotal,
    total,
    cupon: null,
    actualizado: new Date().toISOString(),
  });
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'Almacenamiento no configurado' });

  try {
    // Los videos de cada diseño, para el botón "Videos" del panel: GET /api/pedido?videos=1
    // Leer el Drive tarda 3-4 s, así que se guarda media hora; ?refresh=1 lo
    // relee (para cuando Camila acaba de subir uno).
    if (req.method === 'GET' && req.query.videos) {
      if (!(await esAdmin(req))) return res.status(401).json({ error: 'Necesitás la contraseña del panel.' });
      const KV_VIDEOS = 'videos:disenos:v2';
      if (!req.query.refresh) {
        const c = await kvCmd(['GET', KV_VIDEOS]);
        if (c && c.result) return res.json(JSON.parse(c.result));
      }
      const { videos, fallidas } = await VIDEOS.mapaDeVideos();
      const out = { videos, leido: new Date().toISOString() };
      // Vacío o con carpetas que Drive no contestó: no se guarda, así el
      // próximo intento vuelve a leer en vez de quedar media hora con faltantes.
      if (Object.keys(videos).length && !fallidas) await kvCmd(['SET', KV_VIDEOS, JSON.stringify(out), 'EX', '1800']);
      return res.json(out);
    }

    // Listado para el panel del admin: GET /api/pedido?list=1
    // Devuelve un resumen liviano por pedido (sin los items completos); el detalle
    // se obtiene con GET ?id=<id> o navegando a /pedido/<id>.
    if (req.method === 'GET' && req.query.list) {
      // Esta es la consulta que entregaba la nómina entera de clientes. Solo el panel.
      if (!(await esAdmin(req))) return res.status(401).json({ error: 'Necesitás la contraseña del panel.' });
      // 1) Juntar las claves pedido:* con SCAN (no bloqueante, a diferencia de KEYS).
      //    Iterar hasta cursor '0'; tope de 20 vueltas por seguridad.
      const keys = [];
      let cursor = '0';
      for (let i = 0; i < 20; i++) {
        const s = await kvCmd(['SCAN', cursor, 'MATCH', 'pedido:*', 'COUNT', '200']);
        const r = s && s.result;
        if (!Array.isArray(r)) break;
        cursor = String(r[0]);
        if (Array.isArray(r[1])) keys.push(...r[1]);
        if (cursor === '0') break;
      }
      if (!keys.length) return res.json({ pedidos: [] });

      // 2) Traer los snapshots en bloque (chunks de 100 para no armar un body enorme).
      const pedidos = [];
      for (let i = 0; i < keys.length; i += 100) {
        const chunk = keys.slice(i, i + 100);
        const m = await kvCmd(['MGET', ...chunk]);
        const vals = (m && m.result) || [];
        vals.forEach((v, j) => {
          if (!v) return; // vencido por TTL entre el SCAN y el MGET
          let p;
          try { p = JSON.parse(v); } catch (e) { return; }
          const idPedido = p.id != null ? p.id : chunk[j].replace(/^pedido:/, '');
          pedidos.push({
            id: idPedido,
            // La clave del link, para que el botón "Ver" del panel abra y para poder
            // reenviarle el link a un cliente que lo perdió.
            k: claveDe(idPedido),
            fecha: p.fecha || null,
            cliente: p.cliente || '',
            telefono: p.telefono || '',
            email: p.email || '',
            pago: p.pago || '',
            entrega: p.entrega || '',
            total: p.total || 0,
            subtotal: p.subtotal || 0,
            nItems: Array.isArray(p.items) ? p.items.length : 0,
            // Solo el número: alcanza para el aviso del listado. El detalle se
            // pide con ?id= cuando el admin despliega ese pedido.
            nFaltantes: Array.isArray(p.faltantes) ? p.faltantes.length : 0,
            aparato: p.aparato || '',
          });
        });
      }

      // 3) ¿Salió el mail? La marca `mail:`/`aviso:` la pone el envío cuando le
      //    sale bien (y la borra si falla), así que es el registro de lo enviado.
      //    Los registros de Vercel duran una hora en este plan: esto queda 90 días.
      for (let i = 0; i < pedidos.length; i += 50) {
        const tramo = pedidos.slice(i, i + 50);
        const m = await kvCmd(['MGET', ...tramo.flatMap(p => ['mail:' + clave(p.id), 'aviso:' + clave(p.id)])]);
        const vals = (m && m.result) || [];
        tramo.forEach((p, j) => { p.mailEnviado = vals[2 * j] || null; p.avisoEnviado = vals[2 * j + 1] || null; });
      }

      // 4) Más nuevos primero (fecha ISO → orden lexicográfico sirve).
      pedidos.sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')));
      return res.json({ pedidos });
    }

    // El correo de fin del día con los carritos sin terminar. Lo llama el cron
    // de vercel.json. Sale una sola vez por día aunque lo llamen de nuevo (la
    // marca `resumen-carritos:<día>`), así que dispararlo de afuera no sirve
    // para mandar correos de más. Con CRON_SECRET cargado en Vercel, además
    // pide esa clave.
    if (req.method === 'GET' && req.query.accion === 'resumen-carritos') {
      const secreto = process.env.CRON_SECRET;
      if (secreto && req.headers.authorization !== 'Bearer ' + secreto && !(await esAdmin(req))) {
        return res.status(401).json({ error: 'No autorizado' });
      }
      const dia = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); // día de Argentina
      const marca = 'resumen-carritos:' + dia;
      const tomada = await kvCmd(['SET', marca, new Date().toISOString(), 'NX', 'EX', String(3 * 24 * 3600)]);
      if (tomada && tomada.result === null) return res.json({ ok: true, yaEnviado: true });

      let cfg = {};
      try { cfg = (await kvGet()) || {}; } catch (e) { /* sigue con el respaldo */ }
      const [carritos, pedidos] = await Promise.all([leerTodos('carrito:*'), leerTodos('pedido:*')]);
      const r = await MAIL_CARRITOS.mandarResumen(
        carritos, pedidos,
        cfg.mailAvisoA || process.env.PEDIDOS_AVISO_A,
        'https://' + req.headers.host + '/admin'
      );
      if (!r.ok) {
        await kvCmd(['DEL', marca]); // que se pueda reintentar
        console.error('resumen carritos', r.motivo);
        return res.status(502).json({ error: 'No se pudo mandar el correo' });
      }
      return res.json(r);
    }

    // Los pedidos y carritos de hoy y ayer, para el panel de WhatsApp del Monitor:
    // GET /api/pedido?panel=1 (Darío, 20-10-2026: «que vea los pedidos del día así le
    // escribo si no me habla»).
    //
    // Entra con la sesión del Monitor y NO con la contraseña del panel, que el Monitor no
    // tiene. ⛔ Pide `admin` y no usa `exigirUsuario`: aquél deja pasar sin credencial
    // mientras dure el modo aviso, y esto devuelve teléfonos de clientes.
    if (req.method === 'GET' && req.query.panel) {
      const u = await usuarioValido(req);
      if (!u || !u.admin) return res.status(403).json({ error: 'Esto lo ven solo los administradores.' });
      // `&ids=29561,29580`: además, el link y el total de esos pedidos (los de Logística).
      if (req.query.ids) {
        const [base, links] = await Promise.all([pedidosParaElPanel(), linksDePedidos(String(req.query.ids).split(','))]);
        return res.json({ ...base, links });
      }
      return res.json(await pedidosParaElPanel());
    }

    // Los carritos sin terminar, para el panel: GET /api/pedido?carritos=1
    if (req.method === 'GET' && req.query.carritos) {
      if (!(await esAdmin(req))) return res.status(401).json({ error: 'Necesitás la contraseña del panel.' });
      const carritos = await leerTodos('carrito:*');
      carritos.sort((a, b) => String(b.actualizado || '').localeCompare(String(a.actualizado || '')));
      return res.json({ carritos });
    }

    // Leer un pedido para mostrarlo en la página /pedido/<id>
    if (req.method === 'GET') {
      const id = req.query.id;
      if (!id) return res.status(400).json({ error: 'Falta el número de pedido' });
      const d = await kvCmd(['GET', clave(id)]);
      if (!d || !d.result) return res.status(404).json({ error: 'Pedido no encontrado o vencido' });
      const pedido = JSON.parse(d.result);

      // La clave del link. Se contesta 404 —y no 401— a propósito: sin clave, el
      // de afuera no puede distinguir "existe pero no tenés la clave" de "no
      // existe", así que barrer números no le dice nada.
      if (!(await esAdmin(req)) && !claveOk(id, req.query.k) && !esLinkViejoTolerado(pedido)) {
        return res.status(404).json({ error: 'Pedido no encontrado o vencido' });
      }

      // ?refresh=1 → relee los renglones actuales desde Gestión Nube y actualiza
      // la foto guardada. Si GN falla, devuelve el snapshot tal cual (no rompe).
      if (req.query.refresh) {
        try {
          const fresco = await refrescarDesdeGN(id, pedido, req.headers['x-forwarded-host'] || req.headers.host);
          if (fresco) {
            await kvCmd(['SET', clave(id), JSON.stringify(fresco), 'EX', String(TTL_SECONDS)]);
            // Marca de "sincronizado ahora" SOLO en la respuesta (no se guarda),
            // para que la página muestre "Actualizado" únicamente si releyó de GN.
            fresco.sincronizado = true;
            return res.json((await esAdmin(req)) ? fresco : sinFaltantes(fresco));
          }
        } catch (e) { /* cae al snapshot */ }
      }
      return res.json((await esAdmin(req)) ? pedido : sinFaltantes(pedido));
    }

    // Mandar el mail de "recibimos tu pedido": POST /api/pedido?accion=mail {id, k}
    //
    // Lo pide el navegador del cliente después de guardar el pedido, sin
    // contraseña. Para que nadie lo use para mandarle mails a cualquiera con
    // nuestra firma, tres frenos:
    //   · la clave del link (solo la tiene quien acaba de confirmar),
    //   · UN mail por pedido (marca `mail:<id>` con NX; si falla se borra y se
    //     puede reintentar),
    //   · el mail tiene que estar escrito en la venta de Gestión Nube, que se
    //     crea antes: sin venta real con ese mail, no sale nada.
    // El contenido sale del pedido guardado, nunca de este request.
    if (req.method === 'POST' && req.query.accion === 'mail') {
      const { id, k } = req.body || {};
      if (!id || !claveOk(id, k)) return res.status(401).json({ error: 'Clave inválida' });
      const raw = await kvCmd(['GET', clave(id)]);
      const pedido = raw && raw.result ? JSON.parse(raw.result) : null;
      if (!pedido || !MAIL.mailValido(pedido.email)) return res.status(400).json({ error: 'El pedido no tiene un mail válido' });

      const busq = pedido.erp ? null : await gnGet('/ventas?q=' + encodeURIComponent(id));
      const venta = pedido.erp ? await erpGet(id) : ((busq && busq.data) || []).find(v => String(v.number) === String(id));
      const enGN = venta && String(venta.comments || '').toLowerCase().includes(pedido.email.toLowerCase());
      if (!enGN) return res.status(409).json({ error: 'El mail no coincide con la venta' });

      const base = 'https://' + req.headers.host;
      const link = base + '/pedido/' + encodeURIComponent(id) + '?k=' + claveDe(id);
      // logo-mail.png: el logo recortado (logo.png es 7500×7500 con el dibujo en
      // el centro: en el mail se veía diminuto y pesaba 300 KB).
      const logo = base + '/logo-mail.png';

      // Cada mail con su propia marca de "ya salió": si el del cliente falla y
      // se reintenta, el aviso interno no vuelve a salir (y al revés).
      const unaVez = async (tipo, mandar) => {
        const marca = tipo + ':' + clave(id);
        const tomada = await kvCmd(['SET', marca, new Date().toISOString(), 'NX', 'EX', String(TTL_SECONDS)]);
        if (tomada && tomada.result === null) return { ok: true, yaEnviado: true };
        const r = await mandar();
        if (!r.ok) {
          await kvCmd(['DEL', marca]);
          // El motivo va al log, no al navegador: puede traer detalles del proveedor.
          console.error(tipo + ' pedido', id, r.motivo);
        }
        return r;
      };
      // Los interruptores del panel (Configuración). Si la config no se puede
      // leer, se manda: apagado es una decisión, y tiene que estar escrita.
      let cfg = {};
      try { cfg = (await kvGet()) || {}; } catch (e) { /* sigue con los valores de siempre */ }
      const apagado = { ok: true, apagado: true };
      const [cliente, aviso] = await Promise.all([
        cfg.mailCliente === false ? apagado : unaVez('mail', () => MAIL.mandarMailPedido(pedido, link, logo)),
        cfg.mailAviso === false ? apagado : unaVez('aviso', () => MAIL.mandarAvisoPedido(pedido, link, logo, cfg.mailAvisoA)),
      ]);
      if (!cliente.ok) return res.status(502).json({ error: 'No se pudo mandar el mail', aviso: !!aviso.ok });
      return res.json({ ok: true, aviso: !!aviso.ok });
    }

    // Guardar el carrito mientras el cliente lo arma: POST /api/pedido?accion=carrito
    if (req.method === 'POST' && req.query.accion === 'carrito') {
      const r = await guardarCarrito(req.body || {}, req.headers['user-agent']);
      return res.status(r.status || 200).json(r.body);
    }

    // Guardar un pedido cuando el cliente confirma.
    //
    // Lo llama el navegador del cliente justo después de crear la venta, así que no
    // puede pedir contraseña. Los frenos son otros: se escribe UNA sola vez por
    // número (pisar uno ya guardado pide la contraseña del panel) y el detalle tiene
    // un tamaño máximo. Sin esto, cualquiera podía reescribir el pedido de otro o
    // llenar el almacenamiento con basura.
    if (req.method === 'POST') {
      const pedido = req.body || {};
      if (!pedido.id) return res.status(400).json({ error: 'Falta el número de pedido' });
      if (Array.isArray(pedido.items) && pedido.items.length > 500) {
        return res.status(400).json({ error: 'El pedido tiene demasiados renglones' });
      }
      // La marca que separa "de antes" de "de ahora". El link que se le entrega a
      // este cliente YA lleva la clave, así que a este pedido sí se le puede exigir.
      pedido.conClave = true;
      // Desde qué aparato lo confirmó el cliente. Lo decide el servidor (no se
      // acepta lo que venga en el pedido). Los cargados desde el panel no llevan:
      // ahí el aparato sería el nuestro, no el del cliente.
      delete pedido.aparato;
      if (!(await esAdmin(req))) pedido.aparato = aparatoDe(req.headers['user-agent']);
      // Lo manda el navegador sin contraseña: se guarda recortado o no se guarda.
      if (pedido.faltantes) {
        const f = limpiarFaltantes(pedido.faltantes);
        if (f.length) pedido.faltantes = f; else delete pedido.faltantes;
      }
      const cuerpo = JSON.stringify(pedido);
      if (cuerpo.length > 400_000) return res.status(400).json({ error: 'El detalle del pedido es demasiado grande' });

      // NX = "solo si todavía no existe". El panel sí puede pisar: cuando carga un
      // pedido a mano, a veces lo vuelve a guardar corregido.
      // El orden NX antes de EX es el que ya usa el turno del proxy contra este
      // mismo almacenamiento, así que se sabe que lo acepta.
      const cmd = (await esAdmin(req))
        ? ['SET', clave(pedido.id), cuerpo, 'EX', String(TTL_SECONDS)]
        : ['SET', clave(pedido.id), cuerpo, 'NX', 'EX', String(TTL_SECONDS)];
      const r = await kvCmd(cmd);
      if (!(await esAdmin(req)) && r && r.result === null) {
        return res.status(409).json({ error: 'Ese número de pedido ya estaba guardado' });
      }
      // La clave viaja de vuelta para que quien confirmó pueda armar el link.
      return res.json({ ok: true, k: claveDe(pedido.id) });
    }

    return res.status(405).end();
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
