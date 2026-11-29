import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

// GitHub simulado en memoria: contents con sha, PUT exige el sha actual.
function fakeGitHub(inicial = null) {
  const estado = { contenido: inicial, sha: inicial ? 'sha1' : null, n: 1, puts: 0 };
  const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/contents/')) {
      if (opts.method === 'PUT') {
        const body = JSON.parse(opts.body);
        if ((body.sha ?? null) !== estado.sha) return new Response('{}', { status: 409 });
        estado.puts++;
        estado.n++;
        estado.contenido = Buffer.from(body.content, 'base64').toString('utf8');
        estado.sha = 'sha' + estado.n;
        return new Response(JSON.stringify({ content: { sha: estado.sha } }), { status: 200 });
      }
      if (estado.sha === null) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ sha: estado.sha, encoding: 'base64', content: b64(estado.contenido) }), { status: 200 });
    }
    throw new Error('URL no simulada: ' + u);
  };
  return estado;
}

const ENV_BASE = { GITHUB_TOKEN: 'token-secreto-no-exponer', GITHUB_REPO: 'dueño/datos', GITHUB_BRANCH: 'main' };
let env;
let original;
beforeEach(() => {
  original = globalThis.fetch;
  env = { ...ENV_BASE, APP_CLAVE: 'clave-de-prueba', ASSETS: { fetch: async () => new Response('estatico') } };
});
afterEach(() => { globalThis.fetch = original; });

const req = (path, { metodo = 'GET', clave, cuerpo, texto } = {}) => {
  const headers = {};
  if (clave !== undefined) headers['X-Clave'] = clave;
  if (cuerpo !== undefined || texto !== undefined) headers['Content-Type'] = 'application/json';
  return new Request('https://x.test' + path, {
    method: metodo, headers,
    body: texto ?? (cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined)
  });
};

const movValido = (over = {}) => ({ id: 'g1', mes: '2026-03', concepto: 'Alquiler', categoria: 'vivienda', tipo: 'fijo', monto_c: 3000000, medio: 'transferencia', ...over });

test('health no expone valores de secrets y dice si la clave está activa', async () => {
  fakeGitHub();
  const res = await worker.fetch(req('/api/health'), env);
  const txt = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!txt.includes('token-secreto'));
  assert.ok(!txt.includes('clave-de-prueba'));
  const j = JSON.parse(txt);
  assert.equal(j.tiene_github_token, true);
  assert.equal(j.auth_activa, true);
});

test('rutas /api sin clave correcta responden 401', async () => {
  fakeGitHub();
  assert.equal((await worker.fetch(req('/api/sync'), env)).status, 401);
  assert.equal((await worker.fetch(req('/api/sync', { clave: 'mala' }), env)).status, 401);
  assert.equal((await worker.fetch(req('/api/otra-cosa', { clave: 'mala' }), env)).status, 401);
});

test('GET con clave correcta devuelve el vacío si el archivo no existe', async () => {
  fakeGitHub();
  const res = await worker.fetch(req('/api/sync', { clave: 'clave-de-prueba' }), env);
  const j = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(j.movimientos, []);
  assert.deepEqual(j.categorias, []);
  assert.equal(j._meta.sha, null);
});

test('modo transición: sin APP_CLAVE deja pasar y health lo marca', async () => {
  fakeGitHub();
  const sinClave = { ...env, APP_CLAVE: undefined };
  assert.equal((await worker.fetch(req('/api/sync'), sinClave)).status, 200);
  const j = await (await worker.fetch(req('/api/health'), sinClave)).json();
  assert.equal(j.auth_activa, false);
});

test('POST con forma inválida se rechaza y no toca el archivo', async () => {
  const gh = fakeGitHub();
  const res = await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo: { hola: 'mundo', _baseSha: null } }), env);
  assert.equal(res.status, 400);
  assert.equal(gh.puts, 0);
});

test('POST sin _baseSha se rechaza', async () => {
  fakeGitHub();
  const res = await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo: { movimientos: [], categorias: [] } }), env);
  assert.equal(res.status, 400);
});

test('POST válido guarda en UTF-8 (tildes, ñ, emoji) y devuelve el nuevo sha', async () => {
  const gh = fakeGitHub();
  const cuerpo = { movimientos: [movValido({ concepto: 'Señal 📶 — año' })], categorias: ['vivienda'], _baseSha: null };
  const res = await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo }), env);
  const j = await res.json();
  assert.equal(res.status, 200);
  assert.equal(j.sha, 'sha2');
  const guardado = JSON.parse(gh.contenido);
  assert.equal(guardado.movimientos[0].concepto, 'Señal 📶 — año');
  assert.ok(!('_baseSha' in guardado));
});

test('POST con _baseSha viejo responde 409 con el contenido actual', async () => {
  const actual = JSON.stringify({ movimientos: [movValido({ id: 'remoto' })], categorias: ['vivienda'] });
  const gh = fakeGitHub(actual);
  const res = await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo: { movimientos: [], categorias: [], _baseSha: 'sha-viejo' } }), env);
  const j = await res.json();
  assert.equal(res.status, 409);
  assert.equal(j.movimientos[0].id, 'remoto');
  assert.equal(j._meta.sha, 'sha1');
  assert.equal(gh.puts, 0);
});

test('POST con _baseSha correcto actualiza el archivo', async () => {
  const gh = fakeGitHub(JSON.stringify({ movimientos: [], categorias: [] }));
  const cuerpo = { movimientos: [movValido()], categorias: ['vivienda'], _baseSha: 'sha1' };
  const res = await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo }), env);
  assert.equal(res.status, 200);
  assert.equal(gh.puts, 1);
});

test('ids duplicados y montos fuera de rango se rechazan', async () => {
  fakeGitHub();
  const dup = { movimientos: [movValido(), movValido()], categorias: [], _baseSha: null };
  assert.equal((await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo: dup }), env)).status, 400);
  const neg = { movimientos: [movValido({ monto_c: -5 })], categorias: [], _baseSha: null };
  assert.equal((await worker.fetch(req('/api/sync', { metodo: 'POST', clave: 'clave-de-prueba', cuerpo: neg }), env)).status, 400);
});

test('rutas que no son /api van a los estáticos', async () => {
  fakeGitHub();
  const res = await worker.fetch(req('/index.html'), env);
  assert.equal(await res.text(), 'estatico');
});
