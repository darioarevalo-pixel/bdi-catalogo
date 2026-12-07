// Ingresos proyectados (importaciones por llegar) — compartido en el KV, por marca.
// GET  ?store=bdi|zattia            → { ok, ingresos: [...] }
// POST {store, ingresos, adminUser, adminPass | adminToken} → guarda (solo administradores)
//
// También sirve la config de REPOSICIÓN (vía rewrite /api/reposicion → ?kind=reposicion),
// para no superar el límite de 12 funciones del plan. La reposición es baja sensibilidad
// (mínimos + apagados) → guardado directo sin contraseña.
// GET  ?kind=reposicion&store=...           → { ok, config: {mins, apagados, defaultMin, reservaDeposito} }
// POST ?kind=reposicion {store, config}     → guarda (sin contraseña)
//
// También sirve los teléfonos del CRM (?kind=crmtel) y el seguimiento del CRM
// (?kind=crmseg → mapa id_cliente -> { cadencia, ultimo_contacto, proximo_manual, notas }).
const { tieneSub, usuarioDe } = require('./_admin');
const { exigirUsuario } = require('./_auth');
const crypto = require('crypto');

// Comparación en tiempo constante contra `STOCK_CRON_KEY` (la misma llave del reloj de tn-categorias).
function llaveCronValida(llave) {
  const esperada = process.env.STOCK_CRON_KEY;
  if (!esperada || typeof llave !== 'string') return false;
  const a = crypto.createHash('sha256').update(llave).digest();
  const b = crypto.createHash('sha256').update(esperada).digest();
  return crypto.timingSafeEqual(a, b);
}
const KV_URL   = process.env.KV_REST_API_URL   || process.env.STORAGE_KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.STORAGE_KV_REST_API_TOKEN;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-monitor-auth',
};
async function kvCmd(cmd) {
  const r = await fetch(KV_URL, { method: 'POST', headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const d = await r.json();
  return d.result;
}
const keyFor = b => `ingresos:${b === 'zattia' ? 'zattia' : 'bdi'}`;

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV no configurado' });

  try {
    const store = (req.query?.store || req.body?.store || 'bdi').toLowerCase(); // POST manda store en el body

    // Portero para TODAS las rutas `?kind=`. Acá adentro viven `crmtel`, `crmseg` y `crmleads`:
    // los teléfonos y el seguimiento de los clientes. Estaban abiertos, y ya se bajaron 653
    // teléfonos sin autenticarse. Alcanza con estar en el padrón (no hace falta ser admin): las
    // usan las secciones normales del Monitor. La ruta por defecto —los ingresos proyectados—
    // tiene su propio chequeo de permiso para escribir, más abajo.
    // 🔑 Excepción: el parte de la mañana del Monitor (GitHub Actions, sin persona) lee SÓLO los productos «En preparación»
    // de la reposición de BDI (Darío 6-dic-2026) con `x-stock-cron-key`. Esa llave abre UNA puerta, de lectura:
    // GET ?kind=reposicion&store=bdi&solo=preparacion. Con cualquier otra cosa, 403 (⛔ cae al portero).
    // 🔑 Excepción 2 (Bruno 7-dic-2026): el monitor (recurso `tienda-zattia`) lee SIN sesión SÓLO los productos marcados
    // «Exclusivo online» en la reposición de Zattia, para el cartel de la tienda online:
    // GET ?kind=reposicion&store=zattia&solo=online → { ok, online: [pid] }. Son productos que la tienda YA muestra con el
    // cartel ⇒ ⛔ sensible; ⛔ el resto de la config (mínimos, topes, motivos), y sólo lectura.
    if (req.method === 'GET' && req.query?.kind === 'reposicion' && store === 'zattia' && req.query?.solo === 'online') {
      const raw = await kvCmd(['GET', 'reposicion:zattia']);
      const modos = ((raw ? JSON.parse(raw) : {}).ventas || {}).modosProd || {};
      res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
      return res.status(200).json({ ok: true, online: Object.keys(modos).filter((pid) => modos[pid] && modos[pid].modo === 'online') });
    }
    if (req.headers['x-stock-cron-key'] != null) {
      const esPreparacion = req.method === 'GET' && req.query?.kind === 'reposicion' && store === 'bdi' && req.query?.solo === 'preparacion';
      if (!esPreparacion || !llaveCronValida(req.headers['x-stock-cron-key'])) {
        return res.status(403).json({ error: 'La llave del reloj sólo lee los productos en preparación de BDI.' });
      }
      const raw = await kvCmd(['GET', 'reposicion:bdi']);
      const cfg = raw ? JSON.parse(raw) : {};
      return res.status(200).json({ ok: true, enPreparacion: (cfg && cfg.enPreparacion) || {} });
    }
    if (req.query?.kind && !(await exigirUsuario(req, res, `ingresos:${req.query.kind}`))) return;

    // --- Config de reposición (mínimos por categoría + apagados) — baja sensibilidad, sin contraseña ---
    if (req.query?.kind === 'reposicion') {
      const repoKey = `reposicion:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', repoKey]);
        return res.status(200).json({ ok: true, config: raw ? JSON.parse(raw) : { mins: {}, apagados: [], defaultMin: 4, reservaDeposito: 1 } });
      }
      if (req.method === 'POST') {
        const { config } = req.body || {};
        if (!config || typeof config !== 'object') return res.status(400).json({ error: 'config inválida' });
        await kvCmd(['SET', repoKey, JSON.stringify(config)]);
        return res.status(200).json({ ok: true });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Override de teléfonos del CRM (mapa id_cliente -> teléfono, completado desde el export de GN) ---
    if (req.query?.kind === 'crmtel') {
      const telKey = `crm:tel:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', telKey]);
        return res.status(200).json({ ok: true, map: raw ? JSON.parse(raw) : {} });
      }
      if (req.method === 'POST') {
        const { map } = req.body || {};
        if (!map || typeof map !== 'object') return res.status(400).json({ error: 'map inválido' });
        await kvCmd(['SET', telKey, JSON.stringify(map)]);
        return res.status(200).json({ ok: true, total: Object.keys(map).length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Seguimiento del CRM (mapa id_cliente -> { cadencia, ultimo_contacto, proximo_manual, notas }) ---
    if (req.query?.kind === 'crmseg') {
      const segKey = `crm:seg:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', segKey]);
        return res.status(200).json({ ok: true, map: raw ? JSON.parse(raw) : {} });
      }
      if (req.method === 'POST') {
        const { map } = req.body || {};
        if (!map || typeof map !== 'object') return res.status(400).json({ error: 'map inválido' });
        await kvCmd(['SET', segKey, JSON.stringify(map)]);
        return res.status(200).json({ ok: true, total: Object.keys(map).length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Leads del CRM (prospectos cargados a mano: mapa id_lead -> { nombre, telefono, instagram, ciudad, estado, cadencia, ultimo_contacto, proximo_manual, notas, creado }) ---
    if (req.query?.kind === 'crmleads') {
      const leadsKey = `crm:leads:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', leadsKey]);
        return res.status(200).json({ ok: true, map: raw ? JSON.parse(raw) : {} });
      }
      if (req.method === 'POST') {
        const { map } = req.body || {};
        if (!map || typeof map !== 'object') return res.status(400).json({ error: 'map inválido' });
        await kvCmd(['SET', leadsKey, JSON.stringify(map)]);
        return res.status(200).json({ ok: true, total: Object.keys(map).length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Pedidos marcados «Contactado» a mano en el panel de WhatsApp (Darío, 25-oct-2026) ---
    // El panel lo deduce de WhatsApp Web, pero si el cliente escribe desde otro número que el del
    // pedido no lo une. Clave = últimos 8 dígitos + fecha del pedido → cuándo se marcó (ms).
    // 🔑 El cambio se hace ACÁ, de a uno (POST { clave, marcado }), y no reescribiendo el mapa
    // desde el navegador: así dos pantallas no se pisan. Se borra solo lo de más de 4 días: el
    // panel muestra pedidos de hoy y ayer.
    if (req.query?.kind === 'crmcontactados') {
      const key = `crm:contactados:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      const leer = async () => {
        const raw = await kvCmd(['GET', key]);
        try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
      };
      if (req.method === 'GET') return res.status(200).json({ ok: true, map: await leer() });
      if (req.method === 'POST') {
        const { clave, marcado } = req.body || {};
        if (typeof clave !== 'string' || !clave || clave.length > 80) return res.status(400).json({ error: 'clave inválida' });
        const map = await leer();
        if (marcado) map[clave] = Date.now();
        else delete map[clave];
        const corte = Date.now() - 4 * 24 * 3600 * 1000;
        for (const [k, t] of Object.entries(map)) if (!(Number(t) > corte)) delete map[k];
        await kvCmd(['SET', key, JSON.stringify(map)]);
        return res.status(200).json({ ok: true, map });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Quién está en la comunidad de WhatsApp (lista de teléfonos que manda la extensión del panel) ---
    // Es una foto de la comunidad, no un dato que se edite a mano: la extensión la lee de WhatsApp Web
    // y la reemplaza entera. Vive aparte de `crm:seg` a propósito: así el cruce no pisa las marcas
    // "en difusión" puestas a mano, y un error acá no puede tocar el seguimiento de nadie.
    //
    // 🔴 La guarda de encogimiento es del SERVIDOR y no del navegador: la comunidad se lee de la
    // memoria de WhatsApp, que puede venir a medio cargar (el grupo se ve pero sus participantes
    // todavía no). Una foto a medias dejaría a cientos de clientes marcados "no está" sin que nadie
    // lo note. Nadie se va de golpe de a un tercio de la comunidad en un día.
    if (req.query?.kind === 'crmcomunidad') {
      const comKey = `crm:comunidad:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', comKey]);
        return res.status(200).json({ ok: true, comunidad: raw ? JSON.parse(raw) : null });
      }
      if (req.method === 'POST') {
        const { comunidad, forzar } = req.body || {};
        const crudos = comunidad && Array.isArray(comunidad.tels) ? comunidad.tels : null;
        if (!crudos) return res.status(400).json({ error: 'comunidad inválida' });
        const tels = [...new Set(crudos.map((t) => String(t).replace(/\D/g, '')).filter((t) => t.length >= 8 && t.length <= 15))];
        if (!tels.length || tels.length > 10000) return res.status(400).json({ error: 'comunidad inválida' });
        const previo = await kvCmd(['GET', comKey]);
        const antes = previo ? (JSON.parse(previo).tels || []).length : 0;
        if (!forzar && antes >= 50 && tels.length < antes * 0.7) {
          return res.status(409).json({ error: `la comunidad bajó de ${antes} a ${tels.length} de golpe; no se guardó` });
        }
        const foto = {
          tels,
          grupo: String(comunidad.grupo || '').slice(0, 120),
          participantes: Number(comunidad.participantes) || tels.length,
          actualizado: new Date().toISOString(),
        };
        await kvCmd(['SET', comKey, JSON.stringify(foto)]);
        return res.status(200).json({ ok: true, total: tels.length, actualizado: foto.actualizado });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Banco de mensajes del CRM (array de grupos {grupo, mensajes:[...]}) ---
    if (req.query?.kind === 'mensajes') {
      const msgKey = `mensajes:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', msgKey]);
        return res.status(200).json({ ok: true, bank: raw ? JSON.parse(raw) : null });
      }
      if (req.method === 'POST') {
        const { bank } = req.body || {};
        if (!Array.isArray(bank)) return res.status(400).json({ error: 'bank inválido' });
        await kvCmd(['SET', msgKey, JSON.stringify(bank)]);
        return res.status(200).json({ ok: true, total: bank.length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Tablas de talles vinculadas a productos (map id_producto_TN -> {tipo, talles, gtData, diagramaUrl, html}) ---
    if (req.query?.kind === 'talles') {
      const tallesKey = `talles:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', tallesKey]);
        return res.status(200).json({ ok: true, map: raw ? JSON.parse(raw) : {} });
      }
      if (req.method === 'POST') {
        const { map } = req.body || {};
        if (!map || typeof map !== 'object') return res.status(400).json({ error: 'map inválido' });
        await kvCmd(['SET', tallesKey, JSON.stringify(map)]);
        return res.status(200).json({ ok: true, total: Object.keys(map).length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Solicitudes para sesión de fotos (array de solicitudes) — baja sensibilidad, sin contraseña ---
    if (req.query?.kind === 'sesionfotos') {
      const sfKey = `sesionfotos:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', sfKey]);
        return res.status(200).json({ ok: true, list: raw ? JSON.parse(raw) : [] });
      }
      if (req.method === 'POST') {
        const { list } = req.body || {};
        if (!Array.isArray(list)) return res.status(400).json({ error: 'list inválida' });
        await kvCmd(['SET', sfKey, JSON.stringify(list)]);
        return res.status(200).json({ ok: true, total: list.length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Cupones por marca (array de cupones para aplicar en el local) — baja sensibilidad, sin contraseña ---
    if (req.query?.kind === 'cupones') {
      const cupKey = `cupones:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', cupKey]);
        return res.status(200).json({ ok: true, cupones: raw ? JSON.parse(raw) : [] });
      }
      if (req.method === 'POST') {
        const { cupones } = req.body || {};
        if (!Array.isArray(cupones)) return res.status(400).json({ error: 'cupones inválida' });
        await kvCmd(['SET', cupKey, JSON.stringify(cupones)]);
        return res.status(200).json({ ok: true, total: cupones.length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Verificación de ventas: checklist de discrepancias ya anuladas en GN (por marca) — baja sensibilidad ---
    if (req.query?.kind === 'verifventas') {
      const vvKey = `verifventas:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', vvKey]);
        return res.status(200).json({ ok: true, resueltas: raw ? JSON.parse(raw) : {} });
      }
      if (req.method === 'POST') {
        const { resueltas } = req.body || {};
        if (!resueltas || typeof resueltas !== 'object' || Array.isArray(resueltas)) return res.status(400).json({ error: 'resueltas inválida' });
        await kvCmd(['SET', vvKey, JSON.stringify(resueltas)]);
        return res.status(200).json({ ok: true, total: Object.keys(resueltas).length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    // --- Solicitudes internas de productos (retiros con motivo/aprobación) por marca — baja sensibilidad ---
    if (req.query?.kind === 'solicitudesinternas') {
      const siKey = `solicitudesinternas:${store === 'zattia' ? 'zattia' : 'bdi'}`;
      if (req.method === 'GET') {
        const raw = await kvCmd(['GET', siKey]);
        return res.status(200).json({ ok: true, list: raw ? JSON.parse(raw) : [] });
      }
      if (req.method === 'POST') {
        const { list } = req.body || {};
        if (!Array.isArray(list)) return res.status(400).json({ error: 'list inválida' });
        await kvCmd(['SET', siKey, JSON.stringify(list)]);
        return res.status(200).json({ ok: true, total: list.length });
      }
      return res.status(405).json({ error: 'método no permitido' });
    }

    if (req.method === 'GET') {
      const raw = await kvCmd(['GET', keyFor(store)]);
      return res.status(200).json({ ok: true, ingresos: raw ? JSON.parse(raw) : [] });
    }
    if (req.method === 'POST') {
      const { ingresos } = req.body || {};
      if (!Array.isArray(ingresos)) return res.status(400).json({ error: 'ingresos inválidos' });
      // Ya no alcanza con preguntar "¿es admin?": el monitor desglosó el permiso en dos niveles
      // (`ingresos.nombre`, para poner el nombre comercial de un diseño, y `ingresos.editar`, para
      // manejar la importación entera). Cualquiera de los dos escribe acá; la restricción de QUÉ
      // puede tocar cada uno vive en la pantalla, porque el guardado manda el array completo y este
      // endpoint no puede distinguir qué cambió. Sin este chequeo, el permiso nuevo sería una
      // puerta pintada: la pantalla dejaría escribir y el guardado contestaría 403.
      const usuario = await usuarioDe(req.body);
      const puede = tieneSub(usuario, store, 'ingresos.editar') || tieneSub(usuario, store, 'ingresos.nombre');
      if (!puede) return res.status(403).json({ error: 'No tenés permiso para editar los ingresos proyectados.' });
      await kvCmd(['SET', keyFor(store), JSON.stringify(ingresos)]);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'método no permitido' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
