(function () {
  'use strict';

  var C = globalThis.GastosCore;
  var K = {
    datos: 'gastos_datos_v1',     // caché local: { movimientos, categorias }
    base: 'gastos_base_v1',       // último estado común con el servidor: { sha, movimientos, categorias }
    pendiente: 'gastos_pendiente_v1',
    clave: 'gastos_clave_v1'
  };
  var TIPO_LABEL = {
    fijo: 'Fijo', variable: 'Variable', extraordinario: 'Extraordinario', costo_financiero: 'Costo financiero',
    tarjeta_resumen: 'Resumen de tarjeta', ingreso: 'Ingreso', ingreso_extra: 'Ingreso extra'
  };
  var MEDIO_LABEL = {
    tarjeta: 'Tarjeta', transferencia: 'Transferencia', 'contado/transferencia': 'Contado / transferencia',
    por_definir: 'Por definir', '—': '—'
  };
  var ESTADO_LABEL = { al_dia: 'Al día', pendiente: 'Pendiente', sin_conexion: 'Sin conexión', error: 'Error', sincronizando: 'Sincronizando…' };
  var DEMORA_SYNC_MS = 1500;
  var DEMORA_BAJA_MS = 5000;

  function $(id) { return document.getElementById(id); }

  // ---------- Almacenamiento local (try/catch: puede fallar en modo privado) ----------

  function leer(key) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
  }
  function escribir(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch (e) { return false; }
  }
  function cargarDatos() {
    var d = leer(K.datos);
    if (!d || !Array.isArray(d.movimientos) || !Array.isArray(d.categorias)) {
      return { movimientos: [], categorias: C.CATEGORIAS_BASE.slice() };
    }
    return d;
  }

  var datos = cargarDatos();
  var base = leer(K.base);
  var mes = C.mesActual();
  var filtro = '';
  var panel = 'gastos';          // ingresos | gastos | situacion | historial
  var filtroHist = 'todos';      // todos | ingresos | gastos
  var editandoId = null;
  var formSnapshot = '';
  var bajaEnCurso = null;   // { registro, indice, timer } ; la baja real se sube al vencer el toast
  var timerSync = null, sincronizando = false, otraVuelta = false, reintentos = 0, timerReintento = null;

  function guardarLocal() {
    if (!escribir(K.datos, datos)) mostrarEstado('error');
  }
  function marcarPendiente() { escribir(K.pendiente, true); }
  function hayPendiente() { return leer(K.pendiente) === true; }

  // Guardar localmente no es cambiar datos: save() = guardarLocal() + marcarPendiente().
  function save() {
    guardarLocal();
    marcarPendiente();
    render();
    programarSync();
  }

  // ---------- Estado de sincronización ----------

  function mostrarEstado(estado) {
    var el = $('estadoSync');
    el.textContent = ESTADO_LABEL[estado] || ESTADO_LABEL.error;
    el.setAttribute('data-estado', estado);
  }

  // ---------- Clave compartida ----------

  function clave() {
    try { return localStorage.getItem(K.clave) || ''; } catch (e) { return ''; }
  }

  // Diálogo propio (no prompt): resuelve con la clave o null si se cancela.
  function pedirClave() {
    return new Promise(function (resolver) {
      var dlg = $('dlgClave');
      var form = $('formClave');
      $('errorClave').textContent = '';
      $('inputClave').value = '';
      function limpiar() {
        form.removeEventListener('submit', alEnviar);
        $('claveCancelar').removeEventListener('click', alCancelar);
      }
      function alEnviar(e) {
        e.preventDefault();
        var v = $('inputClave').value;
        if (!v) { $('errorClave').textContent = 'Escribí la clave.'; return; }
        try { localStorage.setItem(K.clave, v); } catch (err) { /* sin persistencia: sigue en memoria de esta pestaña */ }
        limpiar(); dlg.close(); resolver(v);
      }
      function alCancelar() { limpiar(); dlg.close(); resolver(null); }
      form.addEventListener('submit', alEnviar);
      $('claveCancelar').addEventListener('click', alCancelar);
      dlg.showModal();
      $('inputClave').focus();
    });
  }

  // ---------- Red: sincronización con base y 409 ----------

  function errorHttp(status, mensaje, code) {
    var e = new Error(mensaje || 'error');
    e.status = status;
    e.code = code;
    return e;
  }

  async function api(metodo, cuerpo) {
    var res = await fetch('/api/sync', {
      method: metodo,
      headers: { 'Content-Type': 'application/json', 'X-Clave': clave() },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      cache: 'no-store'
    });
    if (res.status === 401) {
      var nueva = await pedirClave();
      if (nueva === null) throw errorHttp(401, 'Clave requerida', 'clave');
      return api(metodo, cuerpo);
    }
    var json = await res.json().catch(function () { return {}; });
    if (res.status === 409) throw errorHttp(409, 'conflicto', 'conflicto');
    if (!res.ok) throw errorHttp(res.status, json.error || 'Error del servidor');
    return json;
  }

  function programarSync(demora) {
    clearTimeout(timerSync);
    timerSync = setTimeout(sincronizar, demora == null ? DEMORA_SYNC_MS : demora);
  }

  // Un ciclo: leer remoto, fusionar con la base, subir si hay cambios propios. 409 → vuelve a leer.
  async function cicloSync() {
    var remoto = await api('GET');
    var sha = remoto._meta ? remoto._meta.sha : null;
    var remotoDatos = { movimientos: remoto.movimientos || [], categorias: remoto.categorias || [] };
    var pend = hayPendiente();

    var fusion = C.fusionarMovimientos(base ? base.movimientos : null, datos.movimientos, remotoDatos.movimientos);
    var categorias = C.fusionarListas(base ? base.categorias : null, datos.categorias, remotoDatos.categorias);
    var fusionado = { movimientos: fusion.movimientos, categorias: categorias };
    if (fusion.conflictos.length) console.warn('Gastos: conflictos resueltos', fusion.conflictos);

    if (pend && C.canon(fusionado) !== C.canon(remotoDatos)) {
      var salida = await api('POST', { movimientos: fusionado.movimientos, categorias: fusionado.categorias, _baseSha: sha });
      datos = fusionado;
      guardarLocal();
      base = { sha: salida.sha, movimientos: fusionado.movimientos, categorias: fusionado.categorias };
    } else {
      datos = fusionado;
      guardarLocal();
      base = { sha: sha, movimientos: remotoDatos.movimientos, categorias: remotoDatos.categorias };
    }
    escribir(K.base, base);
    escribir(K.pendiente, false);
    render();
  }

  async function sincronizar() {
    clearTimeout(timerSync);
    if (sincronizando) { otraVuelta = true; return; }
    if (!navigator.onLine) { mostrarEstado('sin_conexion'); return; }
    sincronizando = true;
    mostrarEstado('sincronizando');
    try {
      var intentos = 0;
      while (true) {
        try {
          await cicloSync();
          break;
        } catch (e) {
          if (e.code === 'conflicto' && intentos < 5) { intentos++; continue; }
          throw e;
        }
      }
      reintentos = 0;
      mostrarEstado(hayPendiente() ? 'pendiente' : 'al_dia');
    } catch (e) {
      if (e.code === 'clave') { mostrarEstado('error'); }
      else if (C.esErrorPermanente(e.status)) { mostrarEstado('error'); mostrarToast(mensajeError(e)); }
      else {
        // Error de red o del servidor: reintento con backoff (los cambios quedan en la cola).
        mostrarEstado(navigator.onLine ? 'error' : 'sin_conexion');
        clearTimeout(timerReintento);
        timerReintento = setTimeout(sincronizar, C.proximaEspera(reintentos));
        reintentos++;
      }
    } finally {
      sincronizando = false;
      if (otraVuelta) { otraVuelta = false; programarSync(); }
    }
  }

  function mensajeError(e) {
    if (e.status === 400) return 'El servidor rechazó los datos: ' + e.message;
    if (e.status === 413) return 'Los datos superan el límite del servidor.';
    return 'Error: ' + e.message;
  }

  // ---------- Render ----------

  function etiquetaMes(m) {
    var partes = m.split('-');
    var d = new Date(Number(partes[0]), Number(partes[1]) - 1, 1);
    return d.toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
  }

  function categoriasDelMes(movs) {
    var set = new Set(datos.categorias);
    movs.forEach(function (m) { set.add(m.categoria); });
    return Array.from(set);
  }

  function renderFiltros(movs) {
    var cont = $('filtros');
    var cats = categoriasDelMes(movs).sort();
    var html = '<button class="chip" type="button" data-cat="" aria-pressed="' + (filtro === '') + '">Todas</button>';
    cats.forEach(function (c) {
      html += '<button class="chip" type="button" data-cat="' + C.esc(c) + '" aria-pressed="' + (filtro === c) + '">' + C.esc(c) + '</button>';
    });
    cont.innerHTML = html;
  }

  function itemHtml(m) {
    var ingreso = C.esIngreso(m);
    var dato = (TIPO_LABEL[m.tipo] || m.tipo) + ' · ' + (MEDIO_LABEL[m.medio] || m.medio || '—');
    if (m.nota) dato += ' · ' + m.nota;
    return '<button class="mov' + (ingreso ? ' mov-ingreso' : '') + '" type="button" data-id="' + C.esc(m.id) + '">' +
      '<span class="mov-texto"><span class="mov-titulo">' + C.esc(m.concepto) + '</span>' +
      '<span class="mov-dato">' + C.esc(dato) + '</span></span>' +
      '<span class="monto">' + (ingreso ? '+ ' : '') + C.esc(C.formatMonto(m.monto_c)) + '</span></button>';
  }

  // Agrupa por categoría con subtotal. Recibe movimientos ya filtrados.
  function gruposHtml(movs) {
    var grupos = {};
    movs.forEach(function (m) { (grupos[m.categoria] = grupos[m.categoria] || []).push(m); });
    var html = '';
    Object.keys(grupos).sort().forEach(function (cat) {
      var items = grupos[cat].slice().sort(function (a, b) { return a.concepto.localeCompare(b.concepto, 'es'); });
      var sub = C.sumar(items);
      html += '<section class="grupo"><h2><span>' + C.esc(cat) + '</span><span>' +
        C.esc(C.formatMonto(sub.gastos > 0 ? sub.gastos : sub.ingresos)) + '</span></h2>';
      items.forEach(function (m) { html += itemHtml(m); });
      html += '</section>';
    });
    return html;
  }

  function renderIngresos(movs) {
    var ingresos = movs.filter(function (m) { return C.esIngreso(m); });
    $('totIngresosPanel').textContent = C.formatMonto(C.sumar(ingresos).ingresos);
    $('listaIngresos').innerHTML = gruposHtml(ingresos);
    $('vacioIngresos').hidden = ingresos.length > 0;
  }

  function renderGastos(movs) {
    var gastos = movs.filter(function (m) { return !C.esIngreso(m); });
    renderFiltros(gastos);
    var visibles = gastos.filter(function (m) { return filtro === '' || m.categoria === filtro; });
    $('lista').innerHTML = gruposHtml(visibles);
    $('vacio').hidden = visibles.length > 0;
  }

  // Desglose simple: suma por clave (concepto o categoría), de mayor a menor.
  function desgloseHtml(movs, clave) {
    var acum = {};
    movs.forEach(function (m) { acum[m[clave]] = (acum[m[clave]] || 0) + m.monto_c; });
    var claves = Object.keys(acum).sort(function (a, b) { return acum[b] - acum[a]; });
    if (!claves.length) return '<p class="vacio-linea">Sin movimientos.</p>';
    return claves.map(function (k) {
      return '<div class="fila-desglose"><span>' + C.esc(k) + '</span><span class="monto">' +
        C.esc(C.formatMonto(acum[k])) + '</span></div>';
    }).join('');
  }

  function renderSituacion(movs) {
    var t = C.sumar(movs);
    $('sitIngresos').textContent = C.formatMonto(t.ingresos);
    $('sitGastos').textContent = C.formatMonto(t.gastos);
    $('sitBalance').textContent = C.formatMonto(t.balance);
    $('sitBalance').className = 'monto' + (t.balance < 0 ? ' negativo' : '');
    $('sitIngresosDetalle').innerHTML = desgloseHtml(movs.filter(function (m) { return C.esIngreso(m); }), 'concepto');
    $('sitGastosDetalle').innerHTML = desgloseHtml(movs.filter(function (m) { return !C.esIngreso(m); }), 'categoria');
  }

  // Historial: todos los meses, del más nuevo al más viejo, con el filtro de tipo.
  function renderHistorial() {
    var porMes = {};
    datos.movimientos.forEach(function (m) { (porMes[m.mes] = porMes[m.mes] || []).push(m); });
    var html = '';
    Object.keys(porMes).sort().reverse().forEach(function (mesK) {
      var visibles = porMes[mesK].filter(function (m) {
        if (filtroHist === 'ingresos') return C.esIngreso(m);
        if (filtroHist === 'gastos') return !C.esIngreso(m);
        return true;
      });
      if (!visibles.length) return;
      var t = C.sumar(visibles);
      var resumen = filtroHist === 'ingresos' ? 'Ingresos ' + C.formatMonto(t.ingresos)
        : filtroHist === 'gastos' ? 'Gastos ' + C.formatMonto(t.gastos)
        : 'Balance ' + C.formatMonto(t.balance);
      html += '<section class="grupo"><h2><span>' + C.esc(etiquetaMes(mesK)) + '</span><span>' + C.esc(resumen) + '</span></h2>';
      visibles.slice().sort(function (a, b) {
        return a.categoria.localeCompare(b.categoria, 'es') || a.concepto.localeCompare(b.concepto, 'es');
      }).forEach(function (m) { html += itemHtml(m); });
      html += '</section>';
    });
    $('listaHistorial').innerHTML = html;
    $('vacioHistorial').hidden = html !== '';
    document.querySelectorAll('[data-hist]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-hist') === filtroHist));
    });
  }

  function mostrarPanel() {
    document.querySelectorAll('[data-panel-sec]').forEach(function (sec) {
      sec.hidden = sec.getAttribute('data-panel-sec') !== panel;
    });
    document.querySelectorAll('[data-tab]').forEach(function (b) {
      var on = b.getAttribute('data-tab') === panel;
      b.classList.toggle('activa', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    $('mesNav').hidden = panel === 'historial';
  }

  function render() {
    $('mesTexto').textContent = etiquetaMes(mes);
    $('mesSelector').value = mes;
    var movs = datos.movimientos.filter(function (m) { return m.mes === mes; });
    renderIngresos(movs);
    renderGastos(movs);
    renderSituacion(movs);
    renderHistorial();
    mostrarPanel();
  }

  function irA(p) {
    panel = p;
    render();
    window.scrollTo(0, 0);
  }

  // ---------- Formulario ----------

  function llenarSelect(sel, opciones, valor) {
    sel.innerHTML = opciones.map(function (o) {
      return '<option value="' + C.esc(o.v) + '">' + C.esc(o.t) + '</option>';
    }).join('');
    sel.value = valor;
  }

  function prepararFormulario(valores) {
    var form = $('formMovimiento');
    var cats = datos.categorias.slice();
    if (valores.categoria && cats.indexOf(valores.categoria) === -1) cats.push(valores.categoria);
    llenarSelect(form.elements.tipo, C.TIPOS.map(function (t) { return { v: t, t: TIPO_LABEL[t] }; }), valores.tipo);
    llenarSelect(form.elements.categoria, cats.map(function (c) {
      var fuera = datos.categorias.indexOf(c) === -1;
      return { v: c, t: fuera ? c + ' (ya no está en la lista)' : c };
    }), valores.categoria);
    llenarSelect(form.elements.medio, C.MEDIOS.map(function (m) { return { v: m, t: MEDIO_LABEL[m] }; }), valores.medio);
    form.elements.concepto.value = valores.concepto || '';
    form.elements.monto.value = valores.monto || '';
    form.elements.mes.value = valores.mes;
    form.elements.nota.value = valores.nota || '';
    $('errores').textContent = '';
    formSnapshot = leerFormulario();
  }

  function leerFormulario() {
    var f = $('formMovimiento').elements;
    return JSON.stringify([f.concepto.value, f.monto.value, f.mes.value, f.tipo.value, f.categoria.value, f.medio.value, f.nota.value]);
  }

  function hayCambiosSinGuardar() {
    return leerFormulario() !== formSnapshot;
  }

  function abrirAlta() {
    editandoId = null;
    $('dlgTitulo').textContent = 'Nuevo movimiento';
    $('btnEliminar').hidden = true;
    // En el panel Ingresos, el alta arranca como ingreso; en el resto, como gasto.
    var esIngreso = panel === 'ingresos';
    prepararFormulario({ concepto: '', monto: '', mes: mes,
      tipo: esIngreso ? 'ingreso' : 'fijo',
      categoria: esIngreso ? 'ingreso' : (datos.categorias[0] || ''),
      medio: esIngreso ? '—' : 'transferencia', nota: '' });
    $('dlgMovimiento').showModal();
    $('formMovimiento').elements.concepto.focus();
  }

  function abrirEditar(id) {
    var m = datos.movimientos.find(function (x) { return String(x.id) === String(id); });
    if (!m) return;
    editandoId = String(m.id);
    $('dlgTitulo').textContent = 'Editar movimiento';
    $('btnEliminar').hidden = false;
    prepararFormulario({
      concepto: m.concepto, monto: formatoEditable(m.monto_c), mes: m.mes, tipo: m.tipo,
      categoria: m.categoria, medio: m.medio, nota: m.nota
    });
    $('dlgMovimiento').showModal();
  }

  // Monto en formato que el parser acepta (1234,5 → "1234,50" con coma decimal).
  function formatoEditable(centavos) {
    var pesos = Math.floor(centavos / 100), resto = centavos % 100;
    var entero = String(pesos).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return resto ? entero + ',' + String(resto).padStart(2, '0') : entero;
  }

  function pedirCierreFormulario() {
    if (!hayCambiosSinGuardar()) { $('dlgMovimiento').close(); return; }
    $('dlgConfirmar').showModal();
  }

  function guardarDesdeFormulario(e) {
    e.preventDefault();
    var f = $('formMovimiento').elements;
    var centavos = C.parseMonto(f.monto.value);
    var registro = {
      id: editandoId || C.nuevoId(new Set(datos.movimientos.map(function (m) { return String(m.id); }))),
      mes: f.mes.value,
      concepto: f.concepto.value.trim(),
      categoria: f.categoria.value,
      tipo: f.tipo.value,
      monto_c: centavos === null ? -1 : centavos,
      medio: f.medio.value,
      fuente: 'app',
      estado: 'confirmado_por_usuario',
      nota: f.nota.value.trim()
    };
    var errores = C.validarMovimiento(registro);
    if (centavos === null) errores.unshift('El monto tiene formato inválido (usá 1.234,50).');
    else if (centavos === 0) errores.unshift('El monto debe ser mayor que cero.');
    if (errores.length) { $('errores').textContent = errores.join(' '); return; }

    if (editandoId) {
      datos.movimientos = datos.movimientos.map(function (m) {
        if (String(m.id) !== editandoId) return m;
        return Object.assign({}, m, registro, { id: m.id, fuente: m.fuente || 'app', estado: m.estado || registro.estado });
      });
    } else {
      datos.movimientos.push(registro);
    }
    mes = registro.mes;
    formSnapshot = leerFormulario();
    $('dlgMovimiento').close();
    save();
  }

  // ---------- Baja con deshacer ----------

  function confirmarBajaPendiente() {
    if (!bajaEnCurso) return;
    clearTimeout(bajaEnCurso.timer);
    bajaEnCurso = null;
    marcarPendiente();
    programarSync();
    ocultarToast();
  }

  function eliminarMovimiento() {
    if (!editandoId) return;
    confirmarBajaPendiente();
    var indice = datos.movimientos.findIndex(function (m) { return String(m.id) === editandoId; });
    if (indice === -1) return;
    var registro = datos.movimientos[indice];
    datos.movimientos.splice(indice, 1);
    guardarLocal();
    $('dlgMovimiento').close();
    bajaEnCurso = { registro: registro, indice: indice, timer: null };
    bajaEnCurso.timer = setTimeout(confirmarBajaPendiente, DEMORA_BAJA_MS);
    mostrarToast('Movimiento eliminado', function () {
      var b = bajaEnCurso;
      if (!b) return;
      clearTimeout(b.timer);
      bajaEnCurso = null;
      datos.movimientos.splice(Math.min(b.indice, datos.movimientos.length), 0, b.registro);
      save();
      ocultarToast();
    });
    render();
  }

  // ---------- Toast ----------

  var timerToast = null;
  function mostrarToast(texto, deshacer) {
    $('toastTexto').textContent = texto;
    var btn = $('toastDeshacer');
    btn.hidden = !deshacer;
    btn.onclick = deshacer || null;
    $('toast').hidden = false;
    clearTimeout(timerToast);
    timerToast = setTimeout(ocultarToast, deshacer ? DEMORA_BAJA_MS : 6000);
  }
  function ocultarToast() {
    clearTimeout(timerToast);
    $('toast').hidden = true;
  }

  // ---------- Menú, importar y exportar ----------

  function alternarMenu(abrir) {
    var m = $('menu');
    var mostrar = abrir === undefined ? m.hidden : abrir;
    m.hidden = !mostrar;
    $('btnMenu').setAttribute('aria-expanded', String(mostrar));
  }

  async function importarArchivo(file) {
    var json;
    try { json = JSON.parse(await file.text()); } catch (e) {
      mostrarToast('El archivo no es JSON válido.'); return;
    }
    if (!json || typeof json.schema !== 'string' || json.schema.indexOf('gastos/') !== 0 || !Array.isArray(json.movimientos)) {
      mostrarToast('Ese archivo no parece una copia de Gastos.'); return;
    }
    var normales = [], rechazados = 0;
    json.movimientos.forEach(function (f) {
      var r = C.normalizarImportado(f);
      if (r) normales.push(r); else rechazados++;
    });
    var porId = new Map(datos.movimientos.map(function (m) { return [String(m.id), m]; }));
    normales.forEach(function (r) { porId.set(r.id, r); });   // lo que trae el archivo, limpio, manda
    datos.movimientos = Array.from(porId.values());
    var cats = new Set(datos.categorias);
    normales.forEach(function (r) { cats.add(r.categoria); });
    datos.categorias = Array.from(cats);
    mes = normales.length ? normales[0].mes : mes;
    save();
    mostrarToast('Importados ' + normales.length + ' movimientos' + (rechazados ? ' (' + rechazados + ' rechazados)' : '') + '.');
  }

  function exportarCopia() {
    var salida = { schema: 'gastos/3', exportado: C.fechaISO(new Date()), movimientos: datos.movimientos, categorias: datos.categorias };
    var blob = new Blob([JSON.stringify(salida, null, 1)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'gastos-' + C.fechaISO(new Date()) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---------- Eventos ----------

  function mover(n) {
    mes = C.sumarMeses(mes, n);
    render();
  }

  function bind() {
    $('btnMenu').addEventListener('click', function (e) { e.stopPropagation(); alternarMenu(); });
    document.addEventListener('click', function () { alternarMenu(false); });
    $('menu').addEventListener('click', function (e) {
      var b = e.target.closest('[data-accion]');
      if (!b) return;
      alternarMenu(false);
      var accion = b.getAttribute('data-accion');
      if (accion === 'sync') sincronizar();
      if (accion === 'importar') $('inputImportar').click();
      if (accion === 'exportar') exportarCopia();
      if (accion === 'clave') pedirClave();
    });
    $('inputImportar').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) importarArchivo(file);
    });

    $('mesAnterior').addEventListener('click', function () { mover(-1); });
    $('mesSiguiente').addEventListener('click', function () { mover(1); });
    $('mesSelector').addEventListener('change', function (e) {
      if (/^\d{4}-\d{2}$/.test(e.target.value)) { mes = e.target.value; render(); }
    });

    $('filtros').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cat]');
      if (!b) return;
      filtro = b.getAttribute('data-cat');
      render();
    });
    ['lista', 'listaIngresos', 'listaHistorial'].forEach(function (id) {
      $(id).addEventListener('click', function (e) {
        var b = e.target.closest('[data-id]');
        if (b) abrirEditar(b.getAttribute('data-id'));
      });
    });
    document.querySelector('.tabs').addEventListener('click', function (e) {
      var b = e.target.closest('[data-tab]');
      if (b) irA(b.getAttribute('data-tab'));
    });
    $('filtrosHist').addEventListener('click', function (e) {
      var b = e.target.closest('[data-hist]');
      if (!b) return;
      filtroHist = b.getAttribute('data-hist');
      render();
    });

    $('fab').addEventListener('click', abrirAlta);
    $('formMovimiento').addEventListener('submit', guardarDesdeFormulario);
    $('btnCancelar').addEventListener('click', pedirCierreFormulario);
    $('btnEliminar').addEventListener('click', eliminarMovimiento);
    $('dlgMovimiento').addEventListener('cancel', function (e) {
      // Escape: no cierra directo si hay cambios sin guardar.
      e.preventDefault();
      pedirCierreFormulario();
    });
    $('confirmarSeguir').addEventListener('click', function () { $('dlgConfirmar').close(); });
    $('confirmarDescartar').addEventListener('click', function () {
      $('dlgConfirmar').close();
      $('dlgMovimiento').close();
    });
    $('confirmarGuardar').addEventListener('click', function () {
      $('dlgConfirmar').close();
      $('formMovimiento').requestSubmit();
    });

    window.addEventListener('online', function () { programarSync(200); });
    window.addEventListener('offline', function () { mostrarEstado('sin_conexion'); });
  }

  // ---------- Arranque ----------

  bind();
  render();
  mostrarEstado(hayPendiente() ? 'pendiente' : 'al_dia');
  programarSync(0);
})();
