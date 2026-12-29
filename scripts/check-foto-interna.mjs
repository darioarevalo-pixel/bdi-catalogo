/**
 * El arnés de `api/_foto-interna.js` y de su cable en `tn-categorias.js`. Sin token y sin tocar tiendas:
 * TiendaNube y el CDN son falsos. El oráculo es el código de salida.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
Object.assign(process.env, { TIENDANUBE_STORE_ID_ZATTIA: '1', TIENDANUBE_TOKEN_ZATTIA: 'x' });
const auth = require('../api/_auth.js');
auth.exigirUsuario = async () => ({ name: 'Prueba' });
const f = require('../api/_foto-interna.js');
const handler = require('../api/tn-categorias.js');

const foto = (n) => fs.readFileSync(new URL(`./fotos-prueba/${n}.jpg`, import.meta.url));
const INTERNA = foto('interna'), COMERCIAL = foto('comercial');
const CDN = { 'i-100-0.jpg': INTERNA, 'c-100-0.jpg': COMERCIAL, 'w-100-0.webp': Buffer.from('RIFF0000WEBP') };
const src = (n) => ({ src: `https://cdn/${n}` });
const bajar = async (u) => { const b = CDN[u.split('/').pop()]; if (!b) throw new Error('404'); return b; };

let fallas = 0;
const caso = async (nombre, fn) => {
  try { await fn(); console.log('  ok  ' + nombre); }
  catch (e) { fallas++; console.log('FALLA  ' + nombre + '\n       ' + e.message.split('\n')[0]); }
};

await caso('reconoce la de Ingresos y deja pasar la comercial', () => {
  assert.equal(f.esFotoInterna(INTERNA), true);
  assert.equal(f.esFotoInterna(COMERCIAL), false);
});
await caso('motivos', async () => {
  const m = (...n) => f.motivoParaNoPublicar(n.map(src), bajar);
  assert.equal(await m('c-1024-1024.jpg'), null);
  assert.equal(await m('w-1024-1024.webp'), null);
  assert.equal(await m('i-1024-1024.jpg'), 'foto-interna');
  assert.equal(await m('c-1024-1024.jpg', 'i-1024-1024.jpg'), 'foto-interna');
  assert.equal(await m('c-1024-1024.jpg', 'no-esta.jpg'), 'foto-sin-leer');
  assert.equal(await m(), 'sin-foto');
  assert.equal(await f.motivoParaNoPublicar(undefined, bajar), 'sin-foto');
});
await caso('el handler publica SÓLO el que tiene foto comercial', async () => {
  const P = { 1: [src('c-1024-1024.jpg')], 2: [src('i-1024-1024.jpg')], 3: [] };
  const puts = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://cdn/')) { const b = await bajar(url); return { ok: true, status: 200, arrayBuffer: async () => b }; }
    const id = url.match(/products\/(\d+)/)?.[1];
    assert.ok(id, 'pedido inesperado: ' + url);
    if (init.method === 'PUT') { puts.push([id, init.body]); return { ok: true, status: 200, json: async () => ({}), text: async () => '{}', headers: new Headers() }; }
    const d = P[id] && { id: Number(id), images: P[id] };
    return { ok: !!d, status: d ? 200 : 404, json: async () => d || {}, text: async () => JSON.stringify(d || {}), headers: new Headers() };
  };
  let out;
  const res = { setHeader() {}, status(s) { this.s = s; return this; }, json(j) { out = j; return this; }, end() { return this; } };
  await handler({ method: 'POST', headers: {}, query: { store: 'zattia' }, body: { accion: 'publicar', ids: [1, 2, 3, 4] } }, res);
  assert.equal(res.s, 200, JSON.stringify(out));
  assert.deepEqual(puts, [['1', '{"published":true}']]);
  assert.equal(out.publicados, 1);
  assert.deepEqual(out.errores.map((e) => [e.id, e.motivo ?? e.status]), [[2, 'foto-interna'], [3, 'sin-foto'], [4, 404]]);
});
await caso('la lectura contesta por producto, y no inventa los que faltan', async () => {
  const audit = require('../api/tiendanube-audit.js');
  const P = { 1: [src('c-1024-1024.jpg')], 2: [src('i-1024-1024.jpg')], 3: [] };
  const metodos = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url); metodos.push(init.method || 'GET');
    if (url.startsWith('https://cdn/')) { const b = await bajar(url); return { ok: true, status: 200, arrayBuffer: async () => b }; }
    const ids = new URL(url).searchParams.get('ids').split(',');
    return { ok: true, status: 200, json: async () => ids.filter((i) => P[i]).map((i) => ({ id: Number(i), images: P[i] })) };
  };
  const pedir = async (q) => { let out; const res = { setHeader() {}, status(s) { this.s = s; return this; }, json(j) { out = j; return this; }, end() { return this; } }; await audit({ method: 'GET', headers: {}, query: { store: 'zattia', ...q } }, res); return [res.s, out]; };
  const [s, d] = await pedir({ fotos_publicar: '1,2,3,4' });
  assert.equal(s, 200, JSON.stringify(d));
  assert.deepEqual(d.motivos, { 1: null, 2: 'foto-interna', 3: 'sin-foto' });
  assert.ok(metodos.every((m) => m === 'GET'));
  assert.equal((await pedir({ fotos_publicar: '1,x' }))[0], 400);
  assert.equal((await pedir({ fotos_publicar: '' }))[0], 400);
});
console.log(fallas ? `\n${fallas} falla(s)` : '\ntodo ok');
process.exit(fallas ? 1 : 0);
