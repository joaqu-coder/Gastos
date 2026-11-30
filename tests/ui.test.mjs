import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright viene preinstalado en el contenedor; si no está, la prueba se omite.
const require = createRequire(import.meta.url);
let chromium = null;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }

const root = fileURLToPath(new URL('../public/', import.meta.url));
const tipos = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

let remoto;
let srv;
let base;
const esperar = async (cond, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (cond()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return cond();
};
const reiniciarRemoto = () => { remoto = { sha: null, movimientos: [], categorias: ['vivienda', 'servicios'] }; };

before(async () => {
  reiniciarRemoto();
  srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/sync') {
      if (req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ...remoto, _meta: { sha: remoto.sha } }));
      }
      let cuerpo = '';
      req.on('data', (c) => { cuerpo += c; });
      req.on('end', () => {
        const j = JSON.parse(cuerpo);
        remoto = { sha: 's' + Date.now() + Math.random(), movimientos: j.movimientos, categorias: j.categorias };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, sha: remoto.sha }));
      });
      return;
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const archivo = normalize(join(root, rel));
    if (!archivo.startsWith(root) || !existsSync(archivo)) { res.statusCode = 404; return res.end('no'); }
    res.setHeader('Content-Type', tipos[extname(archivo)] || 'application/octet-stream');
    res.end(readFileSync(archivo));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(() => { srv?.close(); });

test('alta de movimiento: guarda en centavos, escapa HTML y sincroniza', { skip: !chromium && 'playwright no disponible' }, async () => {
  reiniciarRemoto();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const errores = [];
    page.on('pageerror', (e) => errores.push(e.message));
    await page.goto(base + '/');
    await page.click('#fab');
    await page.fill('input[name=concepto]', 'Supermercado <b>test</b>');
    await page.fill('input[name=monto]', '1.234,50');
    await page.click('button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#lista')?.textContent.includes('Supermercado'));

    const texto = await page.textContent('#lista');
    assert.ok(texto.includes('Supermercado <b>test</b>'), 'el concepto se muestra literal, sin HTML');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#lista b').length), 0);

    // Espera a que el servidor reciba el envío (la app sincroniza en segundo plano).
    const llego = await esperar(() => remoto.movimientos.length === 1, 8000);
    assert.ok(llego, 'el movimiento llegó al servidor');
    await page.waitForFunction(() => document.querySelector('#estadoSync')?.dataset.estado === 'al_dia', null, { timeout: 8000 });
    assert.equal(remoto.movimientos[0].monto_c, 123450);
    assert.equal(remoto.movimientos[0].concepto, 'Supermercado <b>test</b>');

    const desbordado = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(desbordado, false, 'sin scroll horizontal en 390 px');
    assert.deepEqual(errores, [], 'sin errores de JS');
  } finally {
    await browser.close();
  }
});

test('paneles: ingresos, gastos, situación e historial; alta de ingreso manual', { skip: !chromium && 'playwright no disponible' }, async () => {
  reiniciarRemoto();
  const d = new Date();
  const mes = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  const mov = (id, concepto, categoria, tipo, monto_c) => ({ id, mes, concepto, categoria, tipo, monto_c, medio: '—', fuente: 'planilla', estado: 'confirmado_resumen', nota: '' });
  remoto.movimientos = [
    mov('a1', 'Sueldo', 'ingreso', 'ingreso', 1000000),
    mov('a2', 'Alquiler', 'vivienda', 'fijo', 300000)
  ];
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const errores = [];
    page.on('pageerror', (e) => errores.push(e.message));
    await page.goto(base + '/');
    await page.waitForFunction(() => document.querySelector('#listaIngresos')?.textContent.includes('Sueldo'));

    // Gastos (panel inicial): solo el alquiler, sin ingresos.
    const gastos = await page.textContent('#lista');
    assert.ok(gastos.includes('Alquiler') && !gastos.includes('Sueldo'), 'Gastos no muestra ingresos');
    assert.equal(await page.isVisible('#lista'), true);

    // Situación: totales y desgloses.
    await page.click('[data-tab="situacion"]');
    assert.ok((await page.textContent('#sitIngresos')).includes('10.000'), 'ingresos del mes');
    assert.ok((await page.textContent('#sitGastos')).includes('3.000'), 'gastos del mes');
    assert.ok((await page.textContent('#sitIngresosDetalle')).includes('Sueldo'), 'desglose de sueldo');
    assert.ok((await page.textContent('#sitGastosDetalle')).includes('vivienda'), 'desglose por categoría');

    // Ingresos: el + arranca como ingreso y se guarda como tal.
    await page.click('[data-tab="ingresos"]');
    await page.click('#fab');
    assert.equal(await page.inputValue('select[name=tipo]'), 'ingreso');
    await page.fill('input[name=concepto]', 'Venta usada');
    await page.fill('input[name=monto]', '500');
    await page.click('button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#listaIngresos')?.textContent.includes('Venta usada'));
    assert.ok(await esperar(() => remoto.movimientos.some((m) => m.concepto === 'Venta usada' && m.tipo === 'ingreso'), 8000), 'el ingreso llegó al servidor');

    // Gastos no muestra el ingreso nuevo.
    await page.click('[data-tab="gastos"]');
    assert.equal((await page.textContent('#lista')).includes('Venta usada'), false);

    // Historial: todos los movimientos, y el filtro de tipo funciona.
    await page.click('[data-tab="historial"]');
    const hist = await page.textContent('#listaHistorial');
    assert.ok(hist.includes('Sueldo') && hist.includes('Alquiler') && hist.includes('Venta usada'), 'historial completo');
    await page.click('[data-hist="gastos"]');
    const soloGastos = await page.textContent('#listaHistorial');
    assert.ok(soloGastos.includes('Alquiler') && !soloGastos.includes('Sueldo'), 'filtro de gastos en historial');
    assert.equal(await page.isHidden('#mesNav'), true, 'el selector de mes no aparece en historial');

    const desbordado = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(desbordado, false, 'sin scroll horizontal en 390 px');
    assert.deepEqual(errores, [], 'sin errores de JS');
  } finally {
    await browser.close();
  }
});
