// El freno de la foto al publicar en TiendaNube — la acción `publicar` de `tn-categorias.js`.
//
// Ingresos crea el producto oculto con una foto interna, para identificarlo. Al publicar «lo oculto con
// stock» esa foto llegaba a la tienda (10-dic-2026: 4 productos de Zattia). Se la reconoce por su MARCO
// VERDE FLÚOR: medido el 28-dic sobre 3.716 fotos de las tres tiendas, ninguna dudosa.
// ⛔ El nombre del archivo no sirve: las fotos comerciales de BDI también se llaman como el producto.
//
// Se mira TODA foto, no sólo la portada: una interna en segundo lugar también la ve el cliente.
// Una foto que no se pudo leer frena (no se sabe cuál es). Los formatos que no son JPEG pasan: Ingresos
// sube siempre JPEG. `node scripts/check-foto-interna.mjs`

const decodificar = require('./_jpeg-decoder.js');

const esVerdeFluor = (r, g, b) => g > 190 && r < 130 && b < 130;

/** ¿Los cuatro bordes son verde flúor? `img` = { width, height, data } en RGBA. */
function tieneMarcoVerde({ width: w, height: h, data }) {
  let verdes = 0, total = 0;
  const mirar = (x, y) => {
    const i = (y * w + x) * 4;
    total++;
    if (esVerdeFluor(data[i], data[i + 1], data[i + 2])) verdes++;
  };
  for (let x = 0; x < w; x += 4) { mirar(x, 1); mirar(x, h - 2); }
  for (let y = 0; y < h; y += 4) { mirar(1, y); mirar(w - 2, y); }
  return total > 0 && verdes / total > 0.8;
}

/** ¿Este archivo es una foto interna de Ingresos? */
function esFotoInterna(buf) {
  if (!(buf[0] === 0xff && buf[1] === 0xd8)) return false;
  return tieneMarcoVerde(decodificar(buf, { useTArray: true, maxMemoryUsageInMB: 256 }));
}

const chica = (src) => String(src).replace(/-1024-1024(\.\w+)$/, '-100-0$1');

/**
 * ¿Se puede publicar con estas fotos? `bajar(url)` → Buffer (inyectado para poder probarlo).
 * Devuelve null si está bien, o el motivo: 'sin-foto' | 'foto-interna' | 'foto-sin-leer'.
 */
async function motivoParaNoPublicar(imagenes, bajar) {
  const srcs = (imagenes || []).map((i) => i && i.src).filter(Boolean);
  if (!srcs.length) return 'sin-foto';
  const vistas = await Promise.all(srcs.map(async (src) => {
    for (let intento = 0; intento < 2; intento++) {
      try { return esFotoInterna(await bajar(chica(src))); } catch { /* se reintenta una vez */ }
    }
    return null;
  }));
  if (vistas.includes(true)) return 'foto-interna';
  if (vistas.includes(null)) return 'foto-sin-leer';
  return null;
}

async function bajarFoto(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

const MAX_POR_LECTURA = 120;

/**
 * Sólo lectura: qué frenaría cada producto si se lo publicara ahora. `traer(ids)` → [{ id, images }].
 * Devuelve { [id]: null | motivo }. Un id que la tienda no devolvió NO está en la respuesta.
 */
async function motivosDe(ids, traer, bajar) {
  const productos = [];
  for (let i = 0; i < ids.length; i += 30) productos.push(...(await traer(ids.slice(i, i + 30))));
  const out = {};
  let k = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (k < productos.length) {
      const p = productos[k++];
      out[p.id] = await motivoParaNoPublicar(p.images, bajar);
    }
  }));
  return out;
}

const TEXTO = {
  'sin-foto': 'Sin foto',
  'foto-interna': 'Tiene la foto de Ingresos',
  'foto-sin-leer': 'No se pudo leer la foto',
};

module.exports = { tieneMarcoVerde, esFotoInterna, motivoParaNoPublicar, motivosDe, MAX_POR_LECTURA, bajarFoto, TEXTO };
