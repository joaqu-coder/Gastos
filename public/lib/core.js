/*
 * Lógica pura de Gastos: montos, fechas, validación, fusión por registro.
 * Sin DOM. Funciona como script clásico (define globalThis.GastosCore)
 * y como módulo de Node para los tests.
 */
(function () {
  'use strict';

  var MAX_PESOS = 1000000000;            // tope explícito: 1.000 millones de pesos
  var MAX_CENTAVOS = MAX_PESOS * 100;
  var TIPOS = ['fijo', 'variable', 'extraordinario', 'costo_financiero', 'tarjeta_resumen', 'ingreso', 'ingreso_extra'];
  var INGRESOS = ['ingreso', 'ingreso_extra'];
  var MEDIOS = ['tarjeta', 'transferencia', 'contado/transferencia', 'por_definir', '—'];
  var CATEGORIAS_BASE = ['vivienda', 'servicios', 'financiero', 'tarjeta', 'alimentacion', 'personal', 'salud', 'auto', 'personas', 'extraordinario', 'ingreso'];

  // ---------- Montos (centavos enteros) ----------

  // Acepta formato argentino: 1.234,50 | 1234 | 1.234.567. Devuelve centavos o null.
  function parseMonto(texto) {
    var s = String(texto == null ? '' : texto).replace(/\$/g, '').replace(/\s/g, '');
    if (!s) return null;
    if (!/^(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(s)) return null;
    var partes = s.replace(/\./g, '').split(',');
    var pesos = Number(partes[0]);
    var centavos = Number((partes[1] || '') + '00'.slice(0, 2 - (partes[1] || '').length));
    var total = pesos * 100 + centavos;
    return total <= MAX_CENTAVOS ? total : null;
  }

  function formatMonto(centavos) {
    if (!Number.isSafeInteger(centavos)) return '—';
    var signo = centavos < 0 ? '-' : '';
    var pesos = Math.abs(centavos) / 100;
    return signo + '$ ' + new Intl.NumberFormat('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(pesos);
  }

  // ---------- Fechas (siempre locales, nunca toISOString) ----------

  function fechaISO(d) {
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var dia = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + dia;
  }

  function mesActual(d) {
    return fechaISO(d || new Date()).slice(0, 7);
  }

  function esMesValido(s) {
    return typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
  }

  function sumarMeses(mes, n) {
    var y = Number(mes.slice(0, 4));
    var m = Number(mes.slice(5, 7));
    return fechaISO(new Date(y, m - 1 + n, 1)).slice(0, 7);
  }

  // ---------- Texto y HTML ----------

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ESC[c]; });
  }

  // Serialización con claves ordenadas: compara sin falsos cambios.
  function canon(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
      .map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
  }

  // ---------- Validación (una sola función) ----------

  function validarMovimiento(m) {
    var errores = [];
    if (!m || typeof m !== 'object') return ['Movimiento inválido.'];
    if (typeof m.concepto !== 'string' || !m.concepto.trim()) errores.push('Falta el concepto.');
    else if (m.concepto.length > 80) errores.push('El concepto no puede superar 80 caracteres.');
    if (!Number.isSafeInteger(m.monto_c) || m.monto_c < 0 || m.monto_c > MAX_CENTAVOS) {
      errores.push('El monto debe ser un número válido dentro del límite.');
    }
    if (TIPOS.indexOf(m.tipo) === -1) errores.push('Tipo inválido.');
    if (!esMesValido(m.mes)) errores.push('El mes debe tener formato AAAA-MM.');
    if (typeof m.categoria !== 'string' || !m.categoria) errores.push('Falta la categoría.');
    return errores;
  }

  function esIngreso(m) {
    return INGRESOS.indexOf(m.tipo) !== -1;
  }

  // Normaliza una fila de una copia (gastos/2 u otra) a un movimiento de la app.
  function normalizarImportado(f) {
    if (!f || typeof f !== 'object') return null;
    if (f.id === undefined || f.id === null || f.id === '') return null;
    var r = {
      id: String(f.id),
      mes: String(f.mes || ''),
      concepto: String(f.concepto || '').trim().slice(0, 80),
      categoria: String(f.categoria || 'otros'),
      tipo: f.tipo,
      monto_c: Number(f.monto_c),
      medio: f.medio == null ? '—' : String(f.medio),
      fuente: String(f.fuente || 'importado'),
      estado: String(f.estado || ''),
      nota: String(f.nota || '').slice(0, 200)
    };
    return validarMovimiento(r).length ? null : r;
  }

  // ---------- Ids ----------

  function nuevoId(existentes) {
    var id;
    do {
      id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    } while (existentes && existentes.has(id));
    return id;
  }

  // ---------- Fusión por registro (base + local + remoto) ----------

  function mapaPorId(arr) {
    var m = new Map();
    (arr || []).forEach(function (x) { m.set(String(x.id), x); });
    return m;
  }

  // base: lista del último estado común conocido (o null si no hay).
  // Devuelve { movimientos, conflictos }.
  function fusionarMovimientos(base, local, remoto) {
    var conflictos = [];
    var out = [];
    var L = mapaPorId(local);
    var R = mapaPorId(remoto);

    if (base == null) {
      // Sin base: se conserva todo lo remoto; si una misma id difiere, la local va con id nuevo.
      var usados = new Set([].concat(Array.from(L.keys()), Array.from(R.keys())));
      (remoto || []).forEach(function (r) { out.push(r); });
      (local || []).forEach(function (l) {
        var id = String(l.id);
        var r = R.get(id);
        if (!r) { out.push(l); return; }
        if (canon(r) === canon(l)) return;
        var nuevo = Object.assign({}, l, { id: nuevoId(usados) });
        usados.add(nuevo.id);
        conflictos.push({ id: id, accion: 'copia_local', nuevoId: nuevo.id });
        out.push(nuevo);
      });
      return { movimientos: out, conflictos: conflictos };
    }

    var B = mapaPorId(base);
    var ids = Array.from(new Set([].concat(Array.from(L.keys()), Array.from(R.keys()))));
    ids.forEach(function (id) {
      var b = B.get(id), l = L.get(id), r = R.get(id);
      var cl = l ? canon(l) : null, cr = r ? canon(r) : null, cb = b ? canon(b) : null;
      if (cl === cr) { if (l) out.push(l); return; }
      if (!b) {
        // Alta en ambos lados con la misma id: gana local y se registra.
        if (l && r) conflictos.push({ id: id, accion: 'gana_local' });
        out.push(l || r);
        return;
      }
      var lCambio = cl !== cb, rCambio = cr !== cb;
      if (!rCambio) { if (l) out.push(l); return; }   // remoto sin cambios: manda local (una baja local se respeta)
      if (!lCambio) { if (r) out.push(r); return; }   // local sin cambios: manda remoto (una baja remota se respeta)
      // Cambió en los dos lados.
      if (l && r) { out.push(l); conflictos.push({ id: id, accion: 'gana_local' }); return; }
      if (l) out.push(l);       // edición local de un registro que el otro dio de baja: vuelve
      // solo remoto: baja local impone sobre edición remota
    });
    return { movimientos: out, conflictos: conflictos };
  }

  // Listas (categorías): lo que este dispositivo quitó se quita, lo que agregó se suma, el resto es del servidor.
  function fusionarListas(base, local, remoto) {
    var B = new Set(base || []), L = new Set(local || []);
    var quitadas = new Set(Array.from(B).filter(function (x) { return !L.has(x); }));
    var out = (remoto || []).filter(function (x) { return !quitadas.has(x); });
    Array.from(L).forEach(function (x) { if (!B.has(x) && out.indexOf(x) === -1) out.push(x); });
    return out;
  }

  // ---------- Totales ----------

  function sumar(movs) {
    var ingresos = 0, gastos = 0;
    (movs || []).forEach(function (m) {
      if (esIngreso(m)) ingresos += m.monto_c; else gastos += m.monto_c;
    });
    return { ingresos: ingresos, gastos: gastos, balance: ingresos - gastos };
  }

  // ---------- Reintentos ----------

  function proximaEspera(intento) {
    return Math.min(2000 * Math.pow(2, intento), 60000);
  }

  // 4xx salvo 409 (conflicto, se resuelve re-leyendo) y 429 (cuota, se reintenta).
  function esErrorPermanente(status) {
    return status >= 400 && status < 500 && status !== 409 && status !== 429;
  }

  var api = {
    MAX_CENTAVOS: MAX_CENTAVOS,
    TIPOS: TIPOS,
    MEDIOS: MEDIOS,
    CATEGORIAS_BASE: CATEGORIAS_BASE,
    parseMonto: parseMonto,
    formatMonto: formatMonto,
    fechaISO: fechaISO,
    mesActual: mesActual,
    esMesValido: esMesValido,
    sumarMeses: sumarMeses,
    esc: esc,
    canon: canon,
    validarMovimiento: validarMovimiento,
    esIngreso: esIngreso,
    normalizarImportado: normalizarImportado,
    nuevoId: nuevoId,
    fusionarMovimientos: fusionarMovimientos,
    fusionarListas: fusionarListas,
    sumar: sumar,
    proximaEspera: proximaEspera,
    esErrorPermanente: esErrorPermanente
  };

  var root = typeof globalThis !== 'undefined' ? globalThis : this;
  root.GastosCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
