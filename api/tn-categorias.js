// Auto-categorización por modelo de iPhone según stock (BDI).
// GET  → modo PRUEBA: calcula y devuelve el reporte de cambios, sin tocar nada (solo lee).
// POST → APLICA los cambios en TiendaNube (necesita token con write_products).
//
// Regla: para cada producto, cada categoría de modelo (subcategoría de "Modelo de iPhone")
// debe estar SI alguna variante de ese modelo tiene stock; si ninguna tiene, se quita.
// Las categorías que no son de modelo no se tocan.

const STORES = {
  bdi:     { storeId: process.env.TIENDANUBE_STORE_ID,        token: process.env.TIENDANUBE_TOKEN },
  zattia:  { storeId: process.env.TIENDANUBE_STORE_ID_ZATTIA, token: process.env.TIENDANUBE_TOKEN_ZATTIA },
  stunned: { storeId: process.env.TIENDANUBE_STORE_ID_STUNNED || '7516263', token: process.env.TIENDANUBE_TOKEN_STUNNED },
};
const MODELO_PARENT = 36220324; // categoría padre "Modelo de iPhone" (BDI)
// Alias: nombres de variante que en realidad refieren a una categoría con otro nombre (normalizado)
const MODEL_ALIAS = { 'iphone17air': 'iphoneair' };

const { exigirUsuario, usuarioValido } = require('./_auth');
const crypto = require('crypto');

// Comparación en tiempo constante contra `STOCK_CRON_KEY` (ver el portero, más abajo).
function llaveCronValida(llave) {
  const esperada = process.env.STOCK_CRON_KEY;
  if (!esperada || typeof llave !== 'string') return false;
  const a = crypto.createHash('sha256').update(llave).digest();
  const b = crypto.createHash('sha256').update(esperada).digest();
  return crypto.timingSafeEqual(a, b);
}
const tnEliminar = require('./_tn-eliminar');
const fotoInterna = require('./_foto-interna');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  // `x-monitor-auth` es el sobre con la credencial del Monitor. Sin declararlo acá, el preflight
  // del navegador lo rechaza y la llamada no llega nunca (son pedidos cross-origin).
  'Access-Control-Allow-Headers': 'Content-Type, x-monitor-auth',
};
function tnHeaders(token) {
  return { 'Authentication': `bearer ${token}`, 'User-Agent': 'Monitor Areben (brunoarevalo@arebensrl.com)', 'Content-Type': 'application/json' };
}

// --- Tabla de talles dentro de la descripción de TN ---
// La composición vive en `api/_desc-talles.js` y NO acá, por una razón sola: adentro de este
// handler la regla sólo se puede ejercer con token de TiendaNube y escribiendo en una tienda
// viva. Afuera se corre con `node scripts/check-desc-talles.mjs`, sin credenciales.
const { armarDescripcion } = require('./_desc-talles');
const { hashDesc, conservaLaTabla, idiomaDe } = require('./_desc-prosa');
const valEs = v => v?.es || (v && Object.values(v)[0]) || '';
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); // p/ matchear modelos

// De una variante saca los nombres de modelo (maneja "12 / 12 Pro" → ["iPhone 12","iPhone 12 Pro"])
function modelosDeVariante(variant) {
  const out = [];
  (variant.values || []).forEach(v => {
    const txt = valEs(v);
    if (/iphone/i.test(txt)) {
      const resto = txt.replace(/^.*?iphone/i, '').trim(); // lo que sigue a "iPhone"
      resto.split('/').map(p => p.trim()).filter(Boolean).forEach(p => out.push('iPhone ' + p));
    }
  });
  return out;
}

async function tnGet(storeId, token, path) {
  const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/${path}`, { headers: tnHeaders(token) });
  const total = parseInt(r.headers.get('X-Total-Count') || '0', 10);
  const data = await r.json();
  return { ok: r.ok, status: r.status, data, total };
}

async function fetchTodosProductos(storeId, token) {
  const first = await tnGet(storeId, token, 'products?per_page=200&page=1&fields=id,name,categories,variants');
  if (!Array.isArray(first.data)) throw new Error('No se pudieron leer productos: ' + JSON.stringify(first.data).slice(0, 200));
  let all = [...first.data];
  const totalPages = Math.ceil((first.total || first.data.length) / 200);
  for (let p = 2; p <= totalPages && p <= 30; p++) {
    const res = await tnGet(storeId, token, `products?per_page=200&page=${p}&fields=id,name,categories,variants`);
    if (Array.isArray(res.data)) all.push(...res.data);
  }
  return all;
}

// Todas las categorías (id + nombre) — para el desplegable y la asignación masiva por nombre.
async function fetchAllCats(storeId, token) {
  let cats = [], page = 1;
  while (page <= 15) {
    // `parent` viaja para poder mostrar la RUTA en el selector del Monitor. Sin él, dos categorías
    // con el mismo nombre (pasa: `JEANS` está duplicada, y las subcategorías de un sale se llaman
    // igual que las globales) son indistinguibles y se elige a ciegas.
    const r = await tnGet(storeId, token, `categories?per_page=200&page=${page}&fields=id,name,parent`);
    if (!Array.isArray(r.data) || !r.data.length) break;
    cats.push(...r.data); if (r.data.length < 200) break; page++;
  }
  return cats.map(c => ({ id: c.id, name: valEs(c.name), parent: c.parent || null })).filter(c => c.name);
}
const normNombre = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

async function fetchModelCats(storeId, token) {
  // Subcategorías de "Modelo de iPhone": normName → id, y el set de ids de modelo
  let cats = [], page = 1;
  while (page <= 10) {
    const r = await tnGet(storeId, token, `categories?per_page=200&page=${page}&fields=id,name,parent`);
    if (!Array.isArray(r.data) || !r.data.length) break;
    cats.push(...r.data); if (r.data.length < 200) break; page++;
  }
  const map = {}, ids = new Set(), nombre = {};
  cats.filter(c => c.parent === MODELO_PARENT).forEach(c => {
    const nm = valEs(c.name);
    map[norm(nm)] = c.id; ids.add(c.id); nombre[c.id] = nm;
  });
  return { map, ids, nombre };
}

function calcularProducto(p, modelCats) {
  const nombre = valEs(p.name);
  const catActuales = (p.categories || []).map(c => (typeof c === 'object' ? c.id : c)).filter(Boolean);
  // Modelos con stock
  const conStock = new Set();
  (p.variants || []).forEach(v => {
    const st = v.stock; // null = sin gestión de stock (lo tratamos como con stock)
    if (st === null || st > 0) modelosDeVariante(v).forEach(m => conStock.add(norm(m)));
  });
  // Categorías de modelo deseadas (las que tienen stock y existen como categoría)
  const deseadas = new Set();
  conStock.forEach(nm => { const k = MODEL_ALIAS[nm] || nm; if (modelCats.map[k]) deseadas.add(modelCats.map[k]); });
  // Actuales de modelo
  const actualesModelo = catActuales.filter(id => modelCats.ids.has(id));
  const agregar = [...deseadas].filter(id => !actualesModelo.includes(id));
  const quitar = actualesModelo.filter(id => !deseadas.has(id));
  // Categoría padre "Modelo de iPhone": va si hay algún modelo con stock; se saca si no hay ninguno
  const tieneParent = catActuales.includes(MODELO_PARENT);
  const quiereParent = deseadas.size > 0;
  // Nueva lista completa: no-modelo (sin el padre, que va aparte) + deseadas + padre si corresponde
  let nuevas = catActuales.filter(id => !modelCats.ids.has(id) && id !== MODELO_PARENT).concat([...deseadas]);
  if (quiereParent) nuevas.push(MODELO_PARENT);
  const agregarN = agregar.map(id => ({ id, nombre: modelCats.nombre[id] }));
  const quitarN = quitar.map(id => ({ id, nombre: modelCats.nombre[id] }));
  if (quiereParent && !tieneParent) agregarN.push({ id: MODELO_PARENT, nombre: 'Modelo de iPhone' });
  if (!quiereParent && tieneParent) quitarN.push({ id: MODELO_PARENT, nombre: 'Modelo de iPhone' });
  return {
    id: p.id, nombre,
    agregar: agregarN, quitar: quitarN,
    nuevasCategorias: nuevas,
    cambia: agregarN.length > 0 || quitarN.length > 0,
  };
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // --- Portón: una acción DESCONOCIDA muere acá, no cae a la auto-categorización ---
  // 🔴 Sin esto, cualquier `accion` que este archivo no reconozca se saltea todos los `if`
  // de abajo y termina en el bloque final, que recategoriza LA TIENDA ENTERA. No es
  // teórico: pasó el 13-ago-2026 — el monitor mandó `desasignar` con este repo sin deployar
  // y corrió la auto-categorización sobre Zattia. Como los dos repos deployan por separado,
  // el monitor SIEMPRE puede ir un paso adelante, así que la protección va de ESTE lado.
  // 🔑 El patrón es el de `api/datos.js` del monitor: lista BLANCA, y lo que no está muere en
  // 400. Blanca a propósito: una lista negra deja pasar lo que todavía no existe, que es
  // exactamente el caso que muerde.
  // 🔑 Va ANTES de `exigirUsuario` a propósito, y el motivo es la verificación: después del
  // portero, comprobar que este guard está DEPLOYADO exige credenciales, y sin un oráculo
  // barato uno termina dando por hecho que entró — que es justo lo que falló el 13-ago. Acá
  // un `GET ?accion=loquesea` contesta 400 sin escribir nada y sin loguearse. No se filtra
  // nada: los nombres de las acciones ya están en este repo, que es público.
  const ACCIONES_POST = new Set(['descripcion-talles', 'descripcion-prosa', 'publicar', 'ocultar', 'stock', 'asignar', 'desasignar', 'auto-modelos', 'nota-cobro', 'eliminar']);
  const ACCIONES_GET = new Set(['variantes', 'cats', 'descripcion', 'eliminados']);
  const accionBody = req.body && req.body.accion;
  const accionQuery = req.query && req.query.accion;
  if (accionBody && !ACCIONES_POST.has(accionBody)) {
    return res.status(400).json({ error: `acción desconocida: ${accionBody}`, validas: [...ACCIONES_POST] });
  }
  if (accionQuery && !ACCIONES_GET.has(accionQuery)) {
    return res.status(400).json({ error: `acción desconocida: ${accionQuery}`, validas: [...ACCIONES_GET] });
  }

  // Portero. Todo este endpoint escribe en la tienda en vivo: publica, despublica, pisa el
  // stock de hasta 500 variantes y reescribe descripciones. Un POST sin body llega a
  // recategorizar la tienda entera. Alcanza con estar en el padrón —no hace falta ser admin—
  // porque estas pantallas las usa el equipo de marketing.
  //
  // 🔑 **La única excepción es el cron diario de stock de Stunned** (`scripts/sync-stock-stunned.mjs`
  // del monitor, en GitHub Actions): no hay persona detrás, así que entra con `x-stock-cron-key`.
  // Esa llave abre UNA sola puerta —POST `accion:'stock'` sobre `?store=stunned`— y nada más: con
  // la llave y cualquier otra cosa se contesta 403, ⛔ no se cae al portero. Así el token de Tienda
  // Nube no sale nunca de Vercel. Sin `STOCK_CRON_KEY` cargada, la llave no abre nada.
  if (req.headers['x-stock-cron-key'] != null) {
    const esStockStunned = req.method === 'POST' && req.body && req.body.accion === 'stock'
      && String(req.query?.store || '').toLowerCase() === 'stunned';
    if (!esStockStunned || !llaveCronValida(req.headers['x-stock-cron-key'])) {
      return res.status(403).json({ error: 'La llave del cron sólo escribe stock de Stunned.' });
    }
  } else if (!(await exigirUsuario(req, res, 'tn-categorias'))) return;

  const storeKey = (req.query?.store || 'bdi').toLowerCase();
  const cfg = STORES[storeKey];
  if (!cfg || !cfg.storeId || !cfg.token) return res.status(500).json({ error: 'TiendaNube no configurado para ' + storeKey });

  // --- Leer la descripción de UN producto, fresca y con su huella ---
  // GET ?accion=descripcion&productId=123 → { html, hash, lang }
  //
  // Existe aparte del audit porque el audit está CACHEADO, y acá el html que se lee es el que
  // se va a respaldar y el que se va a comparar antes de pisar. Un respaldo sacado de un caché
  // de hace media hora es un respaldo de otra cosa — y es la única copia que va a existir,
  // porque TiendaNube no tiene historial.
  if (req.query?.accion === 'descripcion') {
    const productId = req.query.productId;
    if (!productId) return res.status(400).json({ error: 'Falta productId' });
    try {
      const g = await tnGet(cfg.storeId, cfg.token, `products/${productId}?fields=id,description`);
      if (!g.ok) return res.status(g.status).json({ error: 'No se pudo leer el producto en TN', detalle: JSON.stringify(g.data).slice(0, 200) });
      const descObj = (g.data && g.data.description && typeof g.data.description === 'object') ? g.data.description : {};
      const lang = idiomaDe(descObj);
      const html = typeof descObj[lang] === 'string' ? descObj[lang] : '';
      return res.status(200).json({ ok: true, store: storeKey, productId: String(productId), lang, html, hash: hashDesc(html) });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Anotar un COBRO en la nota interna de una orden (Cobranzas del Monitor) ---
  // POST { accion:'nota-cobro', orderId, linea } → { ok, verificado, yaEstaba }
  //
  // 🔴 TiendaNube ⛔ NO deja marcar una orden como pagada por API: «there is no action to pay an
  // order», sólo una app de MEDIO DE PAGO puede mandar la transacción. `PUT /orders/{id}` acepta
  // `owner_note` y nada más de la plata ⇒ el Monitor registra el cobro en su base, deja esta línea
  // en la orden para quien la mire en el admin, y el «pagado» lo aprieta una persona allá.
  //
  // 🔑 La línea se AGREGA, ⛔ nunca pisa: la nota la escribe también el equipo. Se lee la actual,
  // se suma abajo y se relee. Si la línea ya está (un reintento), ⛔ no se escribe dos veces.
  // La línea llega armada por el Monitor (`lineaDeNota`, con sus tests): acá ⛔ se compone nada.
  if (req.method === 'POST' && req.body && req.body.accion === 'nota-cobro') {
    const orderId = String(req.body.orderId || '');
    const linea = typeof req.body.linea === 'string' ? req.body.linea.trim() : '';
    if (!/^\d+$/.test(orderId)) return res.status(400).json({ error: 'Falta orderId (el id interno de la orden, no el número).' });
    if (!linea || linea.length > 300) return res.status(400).json({ error: 'Falta la línea de la nota (hasta 300 caracteres).' });
    try {
      const base = `https://api.tiendanube.com/v1/${cfg.storeId}/orders/${orderId}`;
      const g = await fetch(base, { headers: tnHeaders(cfg.token) });
      if (!g.ok) return res.status(g.status).json({ error: `No se pudo leer la orden en TN (${g.status})`, detalle: (await g.text()).slice(0, 200) });
      const previa = String((await g.json()).owner_note || '');
      if (previa.includes(linea)) return res.status(200).json({ ok: true, verificado: true, yaEstaba: true });

      const nueva = previa ? `${previa}\n${linea}` : linea;
      const r = await fetch(base, { method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ owner_note: nueva }) });
      if (!r.ok) {
        // 401/403 = el token ⛔ tiene `write_orders`. Se dice con su nombre: el cobro igual quedó
        // registrado del lado del Monitor, lo que falta es el permiso de la app, ⛔ no un reintento.
        const sinPermiso = r.status === 401 || r.status === 403;
        return res.status(r.status).json({ error: sinPermiso ? 'La app de TiendaNube no tiene permiso para escribir órdenes (write_orders).' : 'No se pudo guardar la nota en TN', sinPermiso, detalle: (await r.text()).slice(0, 200) });
      }
      let verificado = false;
      try {
        const g2 = await fetch(base, { headers: tnHeaders(cfg.token) });
        verificado = g2.ok && String((await g2.json()).owner_note || '').includes(linea);
      } catch (_) { /* verificado queda en false y el Monitor lo marca */ }
      return res.status(200).json({ ok: true, verificado, yaEstaba: false });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Escribir la PROSA de un producto (compare-and-swap + relectura) ---
  // POST { accion:'descripcion-prosa', productId, nuevo, hashPrevio }
  //
  // 🔴 El texto llega COMPUESTO: lo arma `lib/tn-desc/bloques.ts` del monitor, que es donde
  // están los tests y donde quien revisa decidió si el residuo se conserva o se tira. Acá NO
  // se vuelve a componer — dos composiciones distintas del mismo campo es lo que se
  // desincroniza. Lo que se hace acá son las tres preguntas que sólo se pueden hacer con la
  // tienda delante: ¿es lo mismo que respaldaron?, ¿se comió la tabla?, ¿la escritura pasó?
  //
  // ⛔ Y el respaldo NO se escribe acá: se escribe ANTES, del lado del monitor, que es el que
  // tiene la tabla. Este endpoint asume que ya está — por eso pide `hashPrevio` y no lo
  // calcula solo: mandarlo es la prueba de que alguien leyó y guardó esa versión.
  if (req.method === 'POST' && req.body && req.body.accion === 'descripcion-prosa') {
    const { productId, nuevo, hashPrevio, htmlTalles } = req.body;
    if (!productId) return res.status(400).json({ error: 'Falta productId' });
    if (!nuevo || typeof nuevo !== 'string') return res.status(400).json({ error: 'Falta el html nuevo' });
    if (!hashPrevio || typeof hashPrevio !== 'string') return res.status(400).json({ error: 'Falta hashPrevio (el respaldo va ANTES de escribir)' });
    try {
      const g = await tnGet(cfg.storeId, cfg.token, `products/${productId}?fields=id,description`);
      if (!g.ok) return res.status(g.status).json({ error: 'No se pudo leer el producto en TN', detalle: JSON.stringify(g.data).slice(0, 200) });
      const descObj = (g.data && g.data.description && typeof g.data.description === 'object') ? g.data.description : {};
      const lang = idiomaDe(descObj);
      const actual = typeof descObj[lang] === 'string' ? descObj[lang] : '';

      // 1. Compare-and-swap. Si alguien la tocó en el medio, no se escribe: el respaldo que
      //    hay guardado es de OTRA versión, y pisar dejaría la única copia apuntando al aire.
      const hashActual = hashDesc(actual);
      if (hashActual !== hashPrevio) {
        return res.status(409).json({
          error: 'La descripción cambió en TiendaNube desde que la leíste. No se escribió nada.',
          hashActual, hashPrevio, html: actual,
        });
      }
      // 2. ¿Esto se comió la tabla de talles?
      if (!conservaLaTabla(actual, nuevo, htmlTalles)) {
        return res.status(400).json({ error: 'El texto nuevo se come la tabla de talles. No se escribió nada.' });
      }

      const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${productId}`, {
        method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ description: { ...descObj, [lang]: nuevo } }),
      });
      if (!r.ok) { const t = await r.text(); return res.status(r.status).json({ error: 'No se pudo guardar la descripción en TN', detalle: t.slice(0, 200) }); }

      // 3. Relectura. Un 200 del PUT no prueba que la escritura haya pasado: se vuelve a leer
      //    y se compara. Si no coincide, se contesta 200 igual —porque escribir se escribió—
      //    pero con `verificado:false`, y del otro lado eso queda marcado en la fila.
      let escrito = null, verificado = false, avisoRelectura = null;
      try {
        const g2 = await tnGet(cfg.storeId, cfg.token, `products/${productId}?fields=id,description`);
        const d2 = (g2.data && g2.data.description && typeof g2.data.description === 'object') ? g2.data.description : {};
        escrito = typeof d2[lang] === 'string' ? d2[lang] : '';
        verificado = escrito === nuevo;
      } catch (e) { avisoRelectura = e.message; }

      return res.status(200).json({
        ok: true, store: storeKey, productId: String(productId), lang,
        escrito, verificado, hashEscrito: escrito == null ? null : hashDesc(escrito), avisoRelectura,
      });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Cargar la TABLA DE TALLES en la descripción del producto (sin pisar el resto) ---
  if (req.method === 'POST' && req.body && req.body.accion === 'descripcion-talles') {
    const productId = req.body.productId;
    const tablaHtml = req.body.tablaHtml;
    if (!productId) return res.status(400).json({ error: 'Falta productId' });
    if (!tablaHtml || typeof tablaHtml !== 'string') return res.status(400).json({ error: 'Falta tablaHtml' });
    try {
      const g = await tnGet(cfg.storeId, cfg.token, `products/${productId}?fields=id,description`);
      if (!g.ok) return res.status(g.status).json({ error: 'No se pudo leer el producto en TN', detalle: JSON.stringify(g.data).slice(0, 200) });
      const descObj = (g.data && g.data.description && typeof g.data.description === 'object') ? g.data.description : {};
      const lang = descObj.es != null ? 'es' : (Object.keys(descObj)[0] || 'es');
      const actual = typeof descObj[lang] === 'string' ? descObj[lang] : '';

      const { nuevo, reemplazo } = armarDescripcion(actual, tablaHtml);

      const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${productId}`, {
        method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ description: { ...descObj, [lang]: nuevo } }),
      });
      if (!r.ok) { const t = await r.text(); return res.status(r.status).json({ error: 'No se pudo guardar la descripción en TN', detalle: t.slice(0, 200) }); }
      return res.status(200).json({ ok: true, store: storeKey, productId, accion: reemplazo ? 'reemplazada' : 'agregada' });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Variantes con SKU / código de barras / color (para completar datos desde TN) ---
  if (req.query?.accion === 'variantes') {
    try {
      let all = [], page = 1;
      while (page <= 30) {
        const r = await tnGet(cfg.storeId, cfg.token, `products?per_page=200&page=${page}&fields=id,name,variants`);
        if (!Array.isArray(r.data) || !r.data.length) break;
        all.push(...r.data); if (r.data.length < 200) break; page++;
      }
      const productos = all.map(p => ({
        id: p.id, name: valEs(p.name),
        variants: (p.variants || []).map(v => ({
          sku: v.sku || null, barcode: v.barcode || null,
          values: (v.values || []).map(x => valEs(x)).filter(Boolean),
        })),
      }));
      return res.status(200).json({ ok: true, total: productos.length, productos });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Listar todas las categorías (para el desplegable) ---
  if (req.query?.accion === 'cats') {
    try {
      const cats = await fetchAllCats(cfg.storeId, cfg.token);
      cats.sort((a, b) => a.name.localeCompare(b.name, 'es'));
      return res.status(200).json({ ok: true, categorias: cats });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Publicar (hacer visibles) productos en TiendaNube ---
  if (req.method === 'POST' && req.body && req.body.accion === 'publicar') {
    try {
      const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
      if (!ids.length) return res.status(400).json({ error: 'Faltan ids de productos.' });
      let publicados = 0; const errores = [];
      for (const id of ids) {
        // Con la foto interna de Ingresos, o sin foto, no se publica: ver `_foto-interna.js`.
        const g = await tnGet(cfg.storeId, cfg.token, `products/${id}?fields=id,images`);
        if (!g.ok) { errores.push({ id, status: g.status, msg: 'No se pudo leer el producto' }); continue; }
        const motivo = await fotoInterna.motivoParaNoPublicar(g.data && g.data.images, fotoInterna.bajarFoto);
        if (motivo) { errores.push({ id, motivo, msg: fotoInterna.TEXTO[motivo] }); continue; }
        const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${id}`, {
          method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ published: true }),
        });
        if (r.ok) publicados++; else { const t = await r.text(); errores.push({ id, status: r.status, msg: t.slice(0, 120) }); }
      }
      return res.status(200).json({ ok: true, publicados, errores });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- El historial de lo eliminado (pestaña «Eliminados» de Productos caducados) ---
  // GET ?accion=eliminados&store=… → { ok, eliminados:[{id, nombre, quien, cuando}] }, lo último primero.
  // Sólo lee. Pide usuario de verdad (no el pase de AUTH_MODO_AVISO) aunque no haya plata ni PII:
  // son nombres de productos y de quién los eliminó, que no tienen por qué salir del equipo.
  if (req.query?.accion === 'eliminados') {
    try {
      if (!(await usuarioValido(req))) return res.status(403).json({ error: 'No se pudo verificar tu sesión del Monitor.' });
      const url = process.env.KV_REST_API_URL || process.env.STORAGE_KV_REST_API_URL;
      const tok = process.env.KV_REST_API_TOKEN || process.env.STORAGE_KV_REST_API_TOKEN;
      if (!url || !tok) return res.status(500).json({ error: 'KV no configurado' });
      const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(['LRANGE', tnEliminar.claveRegistro(storeKey), 0, 1999]) });
      const d = await r.json();
      if (!r.ok || d.error) return res.status(502).json({ error: 'El almacén de datos no respondió bien' });
      const eliminados = (d.result || []).map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
      return res.status(200).json({ ok: true, eliminados });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- ELIMINAR productos de TiendaNube (sección «Productos caducados» del monitor) ---
  // POST { accion:'eliminar', items:[{id, nombre}] } → { ok, resultados:[{id, resultado, motivo}] }
  // 🔴 SIN VUELTA ATRÁS. Los cuatro frenos y el respaldo están en `_tn-eliminar.js`.
  // ⛔ No usa el `exigirUsuario` de arriba: con AUTH_MODO_AVISO prendido ése deja pasar a quien
  // no manda credencial. Acá se pide el usuario de verdad, y que sea Darío o Bruno.
  if (req.method === 'POST' && req.body && req.body.accion === 'eliminar') {
    try {
      const items = Array.isArray(req.body.items) ? req.body.items : [];
      if (!items.length) return res.status(400).json({ error: 'Faltan los productos a eliminar.' });
      if (items.length > tnEliminar.MAX_POR_PEDIDO) return res.status(400).json({ error: `Como máximo ${tnEliminar.MAX_POR_PEDIDO} por pedido.` });
      if (items.some((x) => !x || !x.id || !x.nombre)) return res.status(400).json({ error: 'Cada producto lleva id y nombre.' });
      const u = await usuarioValido(req);
      if (!tnEliminar.puedeEliminar(u)) return res.status(403).json({ error: 'Eliminar de la tienda es sólo para Darío y Bruno.' });
      const deps = {
        // TN corta con 429 cuando se va rápido (medido el 6-oct: 3 de 72 en una tanda de 72). Se
        // espera lo que dice `x-rate-limit-reset` (ms) y se reintenta; si sigue, vuelve el 429 y
        // el producto queda «sin eliminar», sin tocarlo.
        tnFetch: async (path, init) => {
          for (let intento = 0; ; intento++) {
            const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}${path}`, { ...init, headers: tnHeaders(cfg.token) });
            if (r.status !== 429 || intento >= 3) return r;
            const espera = Math.min(Number(r.headers.get('x-rate-limit-reset')) || 1500, 4000);
            await new Promise((ok) => setTimeout(ok, espera));
          }
        },
        kv: async (cmd) => {
          const url = process.env.KV_REST_API_URL || process.env.STORAGE_KV_REST_API_URL;
          const tok = process.env.KV_REST_API_TOKEN || process.env.STORAGE_KV_REST_API_TOKEN;
          if (!url || !tok) throw new Error('KV no configurado');
          const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
          const d = await r.json();
          if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
          return d.result;
        },
      };
      const resultados = [];
      for (const it of items) {
        resultados.push(await tnEliminar.eliminarUno({ store: storeKey, id: it.id, esperado: it.nombre, quien: u.name }, deps));
      }
      console.log(`[tn-eliminar] ${u.name} · ${storeKey} · ` + resultados.map((r) => `${r.id}:${r.resultado}`).join(' '));
      return res.status(200).json({ ok: true, resultados });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Ocultar (despublicar) productos en TiendaNube --- espejo de 'publicar', reversible.
  if (req.method === 'POST' && req.body && req.body.accion === 'ocultar') {
    try {
      const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
      if (!ids.length) return res.status(400).json({ error: 'Faltan ids de productos.' });
      let ocultados = 0; const errores = [];
      for (const id of ids) {
        const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${id}`, {
          method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ published: false }),
        });
        if (r.ok) ocultados++; else { const t = await r.text(); errores.push({ id, status: r.status, msg: t.slice(0, 120) }); }
      }
      return res.status(200).json({ ok: true, ocultados, errores });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // --- Escribir stock ABSOLUTO por variante (sync GN→TN de Stunned) ---
  // POST { store, accion:'stock', updates:[{product_id, variant_id, stock}] }. Setea el stock de
  // cada variante (PUT). El monitor decide qué escribir (dry-run + mapeo validado); acá solo se aplica.
  if (req.method === 'POST' && req.body && req.body.accion === 'stock') {
    const updates = Array.isArray(req.body.updates) ? req.body.updates : [];
    if (!updates.length) return res.status(400).json({ error: 'Faltan updates [{product_id, variant_id, stock}].' });
    if (updates.length > 500) return res.status(400).json({ error: 'Demasiados updates (máx 500).' });
    let aplicados = 0; const errores = [];
    for (const u of updates) {
      const pid = u && u.product_id, vid = u && u.variant_id, stock = u && u.stock;
      if (pid == null || vid == null || stock == null || !Number.isFinite(Number(stock))) {
        errores.push({ product_id: pid, variant_id: vid, error: 'update inválido (falta product_id/variant_id/stock)' });
        continue;
      }
      try {
        const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${pid}/variants/${vid}`, {
          method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ stock: Math.trunc(Number(stock)) }),
        });
        if (r.ok) aplicados++; else { const t = await r.text(); errores.push({ product_id: pid, variant_id: vid, status: r.status, msg: t.slice(0, 150) }); }
      } catch (e) { errores.push({ product_id: pid, variant_id: vid, error: e.message }); }
    }
    return res.status(200).json({ ok: true, store: storeKey, total: updates.length, aplicados, errores });
  }

  // --- Asignación (y desasignación) masiva de categoría ---
  //
  // `desasignar` es el mismo camino al revés y comparte TODO menos una línea: cómo se arma la lista
  // final de categorías del producto. Va acá y no en un bloque propio porque el PUT a TiendaNube
  // —que REEMPLAZA `categories` y es la parte peligrosa— tiene que existir una sola vez.
  //
  // Nació para las subcategorías temporales de un sale (`SALE · TOPS Y BODIES`…): al terminar la
  // campaña hay que sacárselas a 260 productos, y borrar la categoría en TiendaNube no es lo mismo
  // —deja al producto con la referencia colgada— ni se puede hacer de a uno.
  if (req.method === 'POST' && req.body && (req.body.accion === 'asignar' || req.body.accion === 'desasignar')) {
    try {
      const { categoriaId, nombres, items } = req.body;
      const sacando = req.body.accion === 'desasignar';

      // MODO APLICAR POR LOTES: el cliente manda items ya resueltos {id, nombre, nuevas}.
      // Así no re-leemos todos los productos en cada lote y mostramos progreso real.
      if (Array.isArray(items)) {
        let aplicados = 0; const errores = [];
        for (const m of items) {
          if (!m || !m.id || !Array.isArray(m.nuevas)) continue;
          const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${m.id}`, {
            method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ categories: m.nuevas }),
          });
          if (r.ok) aplicados++; else { const t = await r.text(); errores.push({ nombre: m.nombre, status: r.status, msg: t.slice(0, 150) }); }
        }
        return res.status(200).json({ ok: true, modo: 'aplicado', aplicados, errores });
      }

      // MODO PRUEBA: resolver por nombre y devolver el match (con ids) para previsualizar.
      if (!categoriaId || !Array.isArray(nombres) || !nombres.length) return res.status(400).json({ error: 'Falta categoriaId o la lista de nombres.' });
      const catId = Number(categoriaId);
      const [productos, cats] = await Promise.all([
        fetchTodosProductos(cfg.storeId, cfg.token),
        fetchAllCats(cfg.storeId, cfg.token),
      ]);
      const catObj = cats.find(c => c.id === catId);
      if (!catObj) return res.status(400).json({ error: 'La categoría seleccionada no existe.' });
      const byName = {};
      productos.forEach(p => { byName[normNombre(valEs(p.name))] = p; });
      const matched = [], noEncontrados = [], yaTenian = [];
      nombres.forEach(nm => {
        const p = byName[normNombre(nm)];
        if (!p) { noEncontrados.push(nm); return; }
        const actuales = (p.categories || []).map(c => (typeof c === 'object' ? c.id : c)).filter(Boolean);
        // `yaTenian` es "no hay nada que hacerle": al agregar, que ya la tenga; al sacar, que no la
        // tenga. Es lo que hace que repetir la corrida sea seguro y barato.
        const laTiene = actuales.includes(catId);
        if (sacando ? !laTiene : laTiene) { yaTenian.push(valEs(p.name)); return; }
        const nuevas = sacando
          ? actuales.filter(id => id !== catId)
          : [...new Set([...actuales, catId])];
        matched.push({ id: p.id, nombre: valEs(p.name), nuevas });
      });
      // ⚠️ Sacar la última categoría deja al producto SIN NINGUNA, y un producto sin categoría no
      // aparece en la navegación de la tienda: se llega sólo por buscador o por link directo. No se
      // frena —puede ser lo que se quiere—, pero el que aprieta tiene que verlo antes.
      const quedanSinCategoria = sacando ? matched.filter(m => !m.nuevas.length).map(m => m.nombre) : [];
      return res.status(200).json({
        ok: true, modo: 'prueba', accion: sacando ? 'desasignar' : 'asignar', categoria: catObj.name,
        total: nombres.length,
        matched, yaTenian, noEncontrados, quedanSinCategoria, // matched = objetos {id, nombre, nuevas}
      });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // Auto-categorización por modelo de iPhone. GET = informe (no escribe), POST = aplica.
  // ⚠️ El POST PELADO (sin `accion`) sigue aplicando porque es lo que manda hoy el botón
  // "Aplicar" de la card de Categorías (`aplicarCategorias`, `lib/tncat/cliente.ts:45` del
  // monitor). Se lo deja vivo A PROPÓSITO hasta que el monitor mande `accion:'auto-modelos'`
  // y esté deployado: sacarlo antes rompe el botón. Cuando el monitor esté en la calle, se
  // borra el `|| !accionBody` y el POST pelado pasa a ser un 400 como cualquier otro.
  const aplicar = req.method === 'POST' && (accionBody === 'auto-modelos' || !accionBody);

  try {
    const [productos, modelCats] = await Promise.all([
      fetchTodosProductos(cfg.storeId, cfg.token),
      fetchModelCats(cfg.storeId, cfg.token),
    ]);
    const analizados = productos.map(p => calcularProducto(p, modelCats));
    const conCambios = analizados.filter(a => a.cambia);

    let aplicados = 0, errores = [];
    if (aplicar) {
      for (const a of conCambios) {
        const r = await fetch(`https://api.tiendanube.com/v1/${cfg.storeId}/products/${a.id}`, {
          method: 'PUT', headers: tnHeaders(cfg.token), body: JSON.stringify({ categories: a.nuevasCategorias }),
        });
        if (r.ok) aplicados++; else { const t = await r.text(); errores.push({ id: a.id, nombre: a.nombre, status: r.status, msg: t.slice(0, 150) }); }
      }
    }

    return res.status(200).json({
      store: storeKey,
      modo: aplicar ? 'aplicado' : 'prueba',
      total_productos: productos.length,
      total_con_cambios: conCambios.length,
      total_agregados: conCambios.reduce((s, a) => s + a.agregar.length, 0),
      total_quitados: conCambios.reduce((s, a) => s + a.quitar.length, 0),
      aplicados, errores,
      detalle: conCambios.map(a => ({
        id: a.id, nombre: a.nombre,
        agregar: a.agregar.map(x => x.nombre),
        quitar: a.quitar.map(x => x.nombre),
      })),
      generado: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
