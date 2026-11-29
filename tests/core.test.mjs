import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/lib/core.js';

const C = globalThis.GastosCore;

const base = (over = {}) => ({ id: 'a', mes: '2026-01', concepto: 'Luz', categoria: 'servicios', tipo: 'fijo', monto_c: 100000, medio: 'transferencia', fuente: 'app', estado: 'ok', nota: '', ...over });

test('parseMonto: formato argentino a centavos enteros', () => {
  assert.equal(C.parseMonto('1.234,50'), 123450);
  assert.equal(C.parseMonto('1234'), 123400);
  assert.equal(C.parseMonto('1.234.567'), 123456700);
  assert.equal(C.parseMonto('$ 10.000'), 1000000);
  assert.equal(C.parseMonto('0,5'), 50);
});

test('parseMonto: rechaza formatos ambiguos o vacíos', () => {
  assert.equal(C.parseMonto('1.5'), null);
  assert.equal(C.parseMonto('12,345'), null);
  assert.equal(C.parseMonto(''), null);
  assert.equal(C.parseMonto('abc'), null);
  assert.equal(C.parseMonto('2000000000'), null); // sobre el tope
});

test('formatMonto muestra pesos con separador argentino', () => {
  assert.match(C.formatMonto(123450), /1\.234,5/);
  assert.equal(C.formatMonto(1.5), '—');
  assert.equal(C.formatMonto(NaN), '—');
});

test('esc escapa HTML y comillas', () => {
  assert.equal(C.esc('<b>"x" & \'y\'</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');
  assert.equal(C.esc(null), '');
});

test('fechas: mes local y suma de meses sin UTC', () => {
  assert.equal(C.fechaISO(new Date(2026, 0, 31)), '2026-01-31');
  assert.equal(C.sumarMeses('2026-12', 1), '2027-01');
  assert.equal(C.sumarMeses('2026-01', -1), '2025-12');
  assert.equal(C.esMesValido('2026-13'), false);
});

test('canon: no cambia por el orden de las claves', () => {
  assert.equal(C.canon({ a: 1, b: { x: 1, y: 2 } }), C.canon({ b: { y: 2, x: 1 }, a: 1 }));
  assert.notEqual(C.canon({ a: 1 }), C.canon({ a: 2 }));
});

test('validarMovimiento: una sola función, errores legibles', () => {
  assert.deepEqual(C.validarMovimiento(base()), []);
  assert.ok(C.validarMovimiento(base({ concepto: '  ' })).length > 0);
  assert.ok(C.validarMovimiento(base({ monto_c: 1.5 })).length > 0);
  assert.ok(C.validarMovimiento(base({ tipo: 'otro' })).length > 0);
  assert.ok(C.validarMovimiento(base({ mes: '2026-1' })).length > 0);
});

test('normalizarImportado: acepta filas de gastos/2 y descarta las inválidas', () => {
  const r = C.normalizarImportado({ id: 6, mes: '2022-01', concepto: 'Préstamo Nación', categoria: 'financiero', tipo: 'fijo', monto_c: 1470000, medio: 'por_definir', fuente: 'planilla', estado: 'x', nota: '' });
  assert.equal(r.id, '6');
  assert.equal(r.monto_c, 1470000);
  assert.equal(C.normalizarImportado({ id: 1, mes: '2022-01', concepto: 'x', categoria: 'y', tipo: 'fijo', monto_c: 1.2 }), null);
  assert.equal(C.normalizarImportado({ mes: '2022-01', concepto: 'sin id' }), null);
});

test('sumar: ingresos, gastos y balance', () => {
  const t = C.sumar([base({ monto_c: 500 }), base({ id: 'b', tipo: 'ingreso', monto_c: 1200 }), base({ id: 'c', tipo: 'ingreso_extra', monto_c: 100 })]);
  assert.deepEqual(t, { ingresos: 1300, gastos: 500, balance: 800 });
});

test('fusión: cambio solo remoto se conserva', () => {
  const b = [base()];
  const l = [base()];
  const r = [base({ monto_c: 200000 })];
  const { movimientos, conflictos } = C.fusionarMovimientos(b, l, r);
  assert.equal(movimientos[0].monto_c, 200000);
  assert.equal(conflictos.length, 0);
});

test('fusión: cambio solo local se conserva', () => {
  const b = [base()];
  const l = [base({ monto_c: 300000 })];
  const r = [base()];
  assert.equal(C.fusionarMovimientos(b, l, r).movimientos[0].monto_c, 300000);
});

test('fusión: cambio en ambos lados gana local y registra conflicto', () => {
  const b = [base()];
  const l = [base({ monto_c: 300000 })];
  const r = [base({ monto_c: 200000 })];
  const { movimientos, conflictos } = C.fusionarMovimientos(b, l, r);
  assert.equal(movimientos[0].monto_c, 300000);
  assert.equal(conflictos.length, 1);
});

test('fusión: una baja remota se impone si local no cambió', () => {
  const { movimientos } = C.fusionarMovimientos([base()], [base()], []);
  assert.equal(movimientos.length, 0);
});

test('fusión: una baja local se impone si remoto no cambió', () => {
  const { movimientos } = C.fusionarMovimientos([base()], [], [base()]);
  assert.equal(movimientos.length, 0);
});

test('fusión: edición local de un registro que el otro dio de baja, vuelve', () => {
  const { movimientos } = C.fusionarMovimientos([base()], [base({ monto_c: 999 })], []);
  assert.equal(movimientos.length, 1);
  assert.equal(movimientos[0].monto_c, 999);
});

test('fusión: baja local vs edición remota, la baja impone', () => {
  const { movimientos } = C.fusionarMovimientos([base()], [], [base({ monto_c: 999 })]);
  assert.equal(movimientos.length, 0);
});

test('fusión: altas nuevas de ambos lados se conservan', () => {
  const { movimientos } = C.fusionarMovimientos([], [base({ id: 'L1' })], [base({ id: 'R1' })]);
  assert.deepEqual(movimientos.map((m) => m.id).sort(), ['L1', 'R1']);
});

test('fusión sin base: dos copias si una misma id difiere; la local recibe id nuevo', () => {
  const { movimientos, conflictos } = C.fusionarMovimientos(null, [base({ monto_c: 1 })], [base({ monto_c: 2 })]);
  assert.equal(movimientos.length, 2);
  const ids = movimientos.map((m) => m.id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(conflictos[0].accion, 'copia_local');
});

test('fusión sin base y registros iguales: no duplica', () => {
  const { movimientos } = C.fusionarMovimientos(null, [base()], [base()]);
  assert.equal(movimientos.length, 1);
});

test('fusionarListas: quitadas se quitan, agregadas se suman, el resto es del servidor', () => {
  const out = C.fusionarListas(['a', 'b'], ['a', 'c'], ['a', 'b', 'd']);
  assert.deepEqual(out.sort(), ['a', 'c', 'd']);
});

test('reintentos: backoff exponencial con techo de 60 s', () => {
  assert.equal(C.proximaEspera(0), 2000);
  assert.equal(C.proximaEspera(1), 4000);
  assert.equal(C.proximaEspera(2), 8000);
  assert.equal(C.proximaEspera(20), 60000);
});

test('errores 4xx permanentes no se reintentan; 409 y 429 sí', () => {
  assert.equal(C.esErrorPermanente(400), true);
  assert.equal(C.esErrorPermanente(409), false);
  assert.equal(C.esErrorPermanente(429), false);
  assert.equal(C.esErrorPermanente(500), false);
});
