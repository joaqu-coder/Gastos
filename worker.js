// Cloudflare Worker de Gastos: sirve los estáticos y expone /api/* contra un JSON en GitHub.
// Secrets (Runtime variables and secrets): GITHUB_TOKEN, APP_CLAVE.
// Variables (wrangler.toml): GITHUB_REPO (owner/repo privado), GITHUB_BRANCH.

const APPS = {
  '/api/sync': {
    archivo: 'gastos.json',
    nombre: 'gastos',
    // Las claves obligatorias de la forma se derivan de aquí.
    vacio: { movimientos: [], categorias: [] }
  }
};

const MAX_CENTAVOS = 1000000000 * 100;
const MAX_BYTES_CONTENTS = 900 * 1024; // por encima, la escritura por Git Data queda pendiente
const MAX_MOVIMIENTOS = 20000;
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const enc = new TextEncoder();
const dec = new TextDecoder();

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function utf8ToB64(texto) {
  let bin = '';
  for (const b of enc.encode(texto)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  return dec.decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// Comparación en tiempo constante.
function igualesSeguro(a, b) {
  const ea = enc.encode(a), eb = enc.encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}

// Modo transición: sin APP_CLAVE cargada, /api/health muestra auth_activa: false y el Worker deja pasar.
function autorizado(request, env) {
  if (!env.APP_CLAVE) return true;
  const recibida = request.headers.get('X-Clave') || '';
  return igualesSeguro(recibida, env.APP_CLAVE);
}

function validarForma(c, cfg) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'Se esperaba un objeto JSON';
  for (const clave of Object.keys(cfg.vacio)) {
    if (!Array.isArray(c[clave])) return `Falta la lista "${clave}"`;
  }
  if (c.movimientos.length > MAX_MOVIMIENTOS) return 'Demasiados movimientos';
  const ids = new Set();
  for (const m of c.movimientos) {
    if (!m || typeof m !== 'object') return 'Movimiento inválido';
    if (typeof m.id !== 'string' && typeof m.id !== 'number') return 'Movimiento sin id';
    if (ids.has(String(m.id))) return 'Id de movimiento duplicado';
    ids.add(String(m.id));
    if (!Number.isSafeInteger(m.monto_c) || m.monto_c < 0 || m.monto_c > MAX_CENTAVOS) return 'Monto inválido';
    if (typeof m.mes !== 'string' || !MES_RE.test(m.mes)) return 'Mes inválido';
  }
  for (const cat of c.categorias) {
    if (typeof cat !== 'string') return 'Categoría inválida';
  }
  return null;
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gastos-worker',
    'Content-Type': 'application/json'
  };
}

function rama(env) {
  return env.GITHUB_BRANCH || 'main';
}

function urlContenido(env, cfg) {
  return `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${cfg.archivo}`;
}

class ErrorGitHub extends Error {
  constructor(status) {
    super('github');
    this.status = status;
  }
}

async function leerArchivo(env, cfg) {
  const res = await fetch(`${urlContenido(env, cfg)}?ref=${encodeURIComponent(rama(env))}`, { headers: ghHeaders(env) });
  if (res.status === 404) return { sha: null, datos: null };
  if (!res.ok) throw new ErrorGitHub(502);
  const meta = await res.json();
  let contenido;
  if (meta.encoding === 'base64' && meta.content) {
    contenido = b64ToUtf8(meta.content);
  } else {
    // Archivos de más de 1 MB: Contents no devuelve el contenido; se lee el blob.
    const blob = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/git/blobs/${meta.sha}`, { headers: ghHeaders(env) });
    if (!blob.ok) throw new ErrorGitHub(502);
    contenido = b64ToUtf8((await blob.json()).content);
  }
  return { sha: meta.sha, datos: JSON.parse(contenido) };
}

async function escribirArchivo(env, cfg, datos, shaActual, texto) {
  const cuerpo = {
    message: `Actualiza ${cfg.nombre}`,
    content: utf8ToB64(texto),
    branch: rama(env)
  };
  if (shaActual) cuerpo.sha = shaActual;
  return fetch(urlContenido(env, cfg), { method: 'PUT', headers: ghHeaders(env), body: JSON.stringify(cuerpo) });
}

function respuestaConflicto(actual, cfg) {
  const datos = actual.datos || cfg.vacio;
  return json({ error: 'conflicto', _meta: { sha: actual.sha }, ...datos }, 409);
}

async function getSync(env, cfg) {
  const actual = await leerArchivo(env, cfg);
  const datos = actual.datos || cfg.vacio;
  return json({ ...datos, _meta: { sha: actual.sha } });
}

async function postSync(request, env, cfg) {
  let cuerpo;
  try {
    cuerpo = await request.json();
  } catch {
    return json({ error: 'El cuerpo no es JSON válido' }, 400);
  }
  const error = validarForma(cuerpo, cfg);
  if (error) return json({ error }, 400);
  if (!('_baseSha' in cuerpo)) return json({ error: 'Falta _baseSha' }, 400);

  const actual = await leerArchivo(env, cfg);
  if ((actual.sha ?? null) !== (cuerpo._baseSha ?? null)) {
    return respuestaConflicto(actual, cfg);
  }

  const datos = { movimientos: cuerpo.movimientos, categorias: cuerpo.categorias };
  const texto = JSON.stringify(datos, null, 1);
  if (enc.encode(texto).length > MAX_BYTES_CONTENTS) return json({ error: 'El archivo supera el límite de escritura' }, 413);

  const res = await escribirArchivo(env, cfg, datos, actual.sha, texto);
  if (res.status === 409 || res.status === 422) {
    // Otro cambio llegó entre la lectura y la escritura.
    return respuestaConflicto(await leerArchivo(env, cfg), cfg);
  }
  if (!res.ok) return json({ error: 'GitHub rechazó la escritura' }, 502);
  const salida = await res.json();
  return json({ ok: true, sha: salida.content.sha });
}

function health(env) {
  return json({
    tiene_github_token: !!env.GITHUB_TOKEN,
    auth_activa: !!env.APP_CLAVE,
    tiene_binding_assets: !!env.ASSETS,
    repo_configurado: !!env.GITHUB_REPO,
    archivos: Object.values(APPS).map((a) => a.archivo)
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (url.pathname === '/api/health' && request.method === 'GET') return health(env);
    // La puerta de clave va antes que el router: un /api/ nuevo queda protegido por existir.
    if (!autorizado(request, env)) return json({ error: 'clave' }, 401);

    const cfg = APPS[url.pathname];
    if (!cfg) return json({ error: 'No existe' }, 404);
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return json({ error: 'Falta configuración del servidor' }, 500);

    try {
      if (request.method === 'GET') return await getSync(env, cfg);
      if (request.method === 'POST') return await postSync(request, env, cfg);
      return json({ error: 'Método no permitido' }, 405);
    } catch (e) {
      if (e instanceof ErrorGitHub) return json({ error: 'No se pudo hablar con GitHub' }, 502);
      return json({ error: 'Error interno' }, 500);
    }
  }
};
