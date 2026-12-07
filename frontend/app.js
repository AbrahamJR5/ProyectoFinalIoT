'use strict';

const main = document.querySelector('#contenido');
const notice = document.querySelector('#aviso');
const connection = document.querySelector('#estadoConexion');
const MANUAL_KEY = 'picksense-retiro-manual-pendiente-v2';
const WEIGHT_KEY = 'picksense-pesaje-pendiente-v2';
const STATES = new Set(['esperando_referencia', 'retirando', 'listo_para_confirmar',
  'requiere_revision', 'confirmado', 'cancelado']);
const TERMINAL = new Set(['confirmado', 'cancelado']);
const numberFormat = new Intl.NumberFormat('es-MX', {maximumFractionDigits: 2});
let products = [], hardware = {}, weighing = {activa: null, perfiles: {}};
let available = false, lastData = 0, busy = false, lastLayout = '';
let snapshotPromise = null, snapshotAgain = false, ownPromise = null;
let owned = null, ownedAt = 0, ownError = '', ownEpoch = 0, lastReceipt = null;
let panelCache = new Map(), socket, reconnectTimer;

const esc = value => String(value ?? '').replace(/[&<>"']/g,
  c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const validProduct = value => /^C0[1-6]$/.test(value);
const weightProduct = value => /^C0[1-3]$/.test(value);
const validUuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const formatted = (value, unit = '') => finite(value) ? numberFormat.format(value) + unit : '—';
const fresh = () => available && Date.now() - lastData < 8000;
const scaleReady = () => weighing.plataforma?.disponible ?? !!hardware.esp32;
const currentId = () => location.pathname.match(/^\/producto\/(C0[1-6])\/?$/)?.[1];
const productName = id => products.find(p => p.id === id)?.nombre || id;

function message(text) { notice.textContent = text; }
function readPending(key, validate) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (validate(value)) return value;
    message('No se pudo recuperar una operación de esta pestaña. Consulta el historial antes de repetir un retiro.');
  } catch {
    message('El almacenamiento de sesión no está disponible. Se necesita para proteger los retiros ante interrupciones.');
  }
  return null;
}
let manualPending = readPending(MANUAL_KEY, value => value && /^C0[4-6]$/.test(value.id) &&
  validUuid(value.body?.requestId) && value.body?.modo === 'manual' &&
  Number.isSafeInteger(value.body?.cantidad) && value.body.cantidad > 0);
let weightPending = readPending(WEIGHT_KEY, value => value &&
  validUuid(value.requestId) && weightProduct(value.producto) &&
  /^[0-9a-f]{64}$/.test(value.ownerToken) &&
  (value.id === null || validUuid(value.id)) &&
  [null, undefined, 'confirmar', 'cancelar'].includes(value.pendingAction));

function savePending(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); return true; }
  catch {
    message('No se pudo conservar la operación en esta pestaña. Habilita el almacenamiento de sesión antes de continuar.');
    return false;
  }
}
function removePending(key) {
  try { sessionStorage.removeItem(key); } catch {
  }
}
function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)),
    value => value.toString(16).padStart(2, '0')).join('');
}
function uuid() {
  // getRandomValues funciona también con HTTP dentro de la red local.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' +
    hex.slice(16, 20) + '-' + hex.slice(20);
}
function actionButton(action, text, enabled, attributes = '') {
  return '<button type="button" data-action="' + action + '" ' +
    (enabled ? '' : 'disabled ') + attributes + '>' + esc(text) + '</button>';
}
function panel(id, html) {
  const target = document.getElementById(id);
  if (target && panelCache.get(id) !== html) {
    target.innerHTML = html;
    panelCache.set(id, html);
  }
}
function photo(product) {
  return '<div class="imagen-contenedor"><img class="imagen" src="/imagenes/' +
    esc(product.imagen) + '" alt="' + esc(product.nombre) + '">' +
    '<span class="nota" hidden>Imagen no disponible</span></div>';
}
function card(product, detail = false) {
  const heading = detail ? 'h2' : 'h3';
  return '<article class="tarjeta">' + photo(product) + '<' + heading + ' class="nombre">' +
    esc(product.nombre) + '</' + heading + '><span class="identificador">' +
    esc(product.id) + ' · GPIO ' + esc(product.gpio) + '</span><p class="ubicacion">' +
    esc(product.ubicacion) + '</p><p class="cantidad" data-stock="' + product.id + '">' +
    esc(product.cantidad) + '</p><p class="etiqueta-cantidad">piezas disponibles</p>' +
    '<p class="led-estado" data-led-state="' + product.id + '">Estado LED desconocido</p>' +
    '<button type="button" class="btn-led" data-led="' + product.id +
    '" disabled>Esperando ESP32</button></article>';
}
function buildLayout() {
  const id = currentId();
  const signature = JSON.stringify([id, products.map(p =>
    [p.id, p.nombre, p.fila, p.ubicacion, p.gpio, p.led, p.imagen])]);
  if (signature === lastLayout || !products.length) return;
  const savedAmount = document.querySelector('#cantidad')?.value;
  const selected = products.find(p => p.id === id);
  let content;
  if (id && !selected) {
    content = '<p>Producto no encontrado.</p><a href="/">Volver al inventario</a>';
  } else if (selected) {
    const operation = weightProduct(id) ? '<section class="operacion"><div id="pesajeProducto"></div>' +
      '<form id="capturaPesaje" hidden><label for="piezasContadas">Piezas retiradas</label>' +
      '<input id="piezasContadas" type="number" min="1" step="1" required inputmode="numeric">' +
      '<button type="submit">Confirmar retiro</button></form></section>' :
      '<section class="operacion"><h2>Registrar retiro</h2>' +
      '<p>Indica las piezas que retiraste de este contenedor.</p>' +
      '<form id="retiroManual"><label for="cantidad">Piezas retiradas</label>' +
      '<input id="cantidad" name="cantidad" type="number" min="1" step="1" required inputmode="numeric">' +
      '<button class="btn-actualizar" type="submit" disabled>Confirmar retiro</button></form></section>';
    content = '<section class="detalle"><a class="btn-regresar" href="/">← Inventario</a>' +
      card(selected, true) + operation + '</section>';
  } else {
    const sorted = [...products].sort((a, b) => a.id.localeCompare(b.id));
    content = ['superior', 'inferior'].map(row => '<section><h2 class="titulo-fila">Fila ' + row +
      '</h2><div class="fila">' + sorted.filter(p => p.fila === row).map(p => card(p)).join('') +
      '</div></section>').join('') +
      '<div class="resumen">Acerca el teléfono a la etiqueta NFC del contenedor para abrir su ficha. ' +
      'En la fila inferior, inicia el pesaje antes de retirar material.</div>';
  }
  main.innerHTML = '<section id="sesionGlobal" aria-label="Operación de la plataforma"></section>' +
    '<section id="recibo" aria-live="polite"></section><section id="manualPendiente"></section>' +
    content + '<section id="sensores" class="sensores" aria-label="Sensores del almacenamiento"></section>';
  panelCache = new Map();
  lastLayout = signature;
  if (savedAmount && document.querySelector('#cantidad')) document.querySelector('#cantidad').value = savedAmount;
  for (const img of main.querySelectorAll('img')) img.addEventListener('error', () => {
    img.hidden = true;
    img.nextElementSibling.hidden = false;
  });
}
function activeSession() {
  return weighing.activa && !TERMINAL.has(weighing.activa.estado) ? weighing.activa : null;
}
function receiptHtml() {
  if (!lastReceipt) return '';
  if (lastReceipt.estado === 'cancelado') {
    return '<div class="recibo recibo-cancelado"><h2>Sesión cancelada</h2>' +
      '<p>Se cerró el pesaje de ' + esc(productName(lastReceipt.producto)) +
      '. No se descontaron piezas.</p></div>';
  }
  const movement = lastReceipt.movimiento;
  return '<div class="recibo"><h2>Retiro guardado</h2><p><strong>' + esc(movement.retiradas) +
    ' piezas de ' + esc(productName(movement.producto)) + '</strong></p><p>Existencias restantes: ' +
    esc(movement.restante) + '.</p><p class="nota">' + (lastReceipt.conteo === 'captura' ?
      'Cambio de carga validado por el HX711. Cantidad capturada por el operador.' :
      'Cantidad calculada a partir de la medición de peso.') + '</p>' +
    '<a href="/historial">Consultar historial</a></div>';
}
function paintGlobal() {
  const active = activeSession();
  let html = '';
  if (weightPending && currentId() !== weightPending.producto) {
    html = '<div class="alerta"><strong>Tienes un pesaje pendiente de ' +
      esc(productName(weightPending.producto)) + '.</strong><p>Continúa en su ficha para conocer el resultado.</p>' +
      '<a class="enlace-boton" href="/producto/' + weightPending.producto + '">Volver a mi pesaje</a></div>';
  } else if (active && (!weightPending?.id || active.id !== weightPending.id)) {
    html = '<div class="reserva"><strong>Plataforma inferior ocupada</strong><p>Hay una operación de ' +
      esc(productName(active.producto)) + ' en curso. Espera a que termine; esta pestaña no puede confirmarla.</p></div>';
  }
  panel('sesionGlobal', html);
  panel('recibo', receiptHtml());
  panel('manualPendiente', manualPending ? '<div class="alerta"><strong>Retiro manual pendiente</strong><p>' +
    esc(manualPending.body.cantidad) + ' piezas de ' + esc(productName(manualPending.id)) +
    '. Consulta o reintenta la misma operación antes de registrar otra.</p>' +
    actionButton('retry-manual', 'Consultar o reintentar retiro pendiente', fresh() && !busy) + '</div>' : '');
}
function weightPanelHtml(product) {
  const capture = (owned?.conteo ?? weighing.perfiles?.[product.id]?.conteo) === 'captura';
  const prefix = '<h2>' + (capture ? 'Retiro con HX711' : 'Retiro por peso') + '</h2><ol class="pasos">' +
    '<li>Inicia antes de retirar.</li><li>Espera la referencia.</li>' +
    '<li>Retira solo este material.</li><li>' + (capture ?
      'Espera el cambio de carga e introduce cuántas piezas retiraste.' :
      'Revisa y confirma la cantidad calculada.') + '</li></ol>';
  if (weightPending && weightPending.producto !== product.id) {
    return prefix + '<p class="alerta">Ya tienes una sesión en otro contenedor. Vuelve a ella para terminarla.</p>';
  }
  if (!weightPending) {
    const profile = weighing.perfiles?.[product.id];
    const active = activeSession();
    let hint = 'Deja todos los recipientes en su lugar. No retires piezas hasta que se indique.';
    if (!profile?.disponible) hint = 'Falta configurar la equivalencia del material de este contenedor.';
    else if (active) hint = 'La plataforma está ocupada. Espera a que termine la otra operación.';
    else if (!scaleReady()) hint = 'Espera una lectura válida del HX711 para iniciar.';
    else if (product.cantidad <= 0) hint = 'Este contenedor no tiene existencias para retirar.';
    return prefix + '<p class="instruccion">' + hint + '</p>' +
      actionButton('start-weight', 'Iniciar retiro', fresh() && !busy && !active &&
        !!profile?.disponible && scaleReady() && product.cantidad > 0);
  }
  if (!weightPending.id) {
    return prefix + '<div class="alerta"><h3>Inicio pendiente de confirmar</h3>' +
      '<p>No retires material todavía. Recupera el resultado del mismo inicio; no se creará otra operación.</p>' +
      actionButton('retry-start', 'Consultar o reintentar el inicio', fresh() && !busy) + '</div>';
  }
  if (!owned) {
    return prefix + '<p class="instruccion">Consultando tu sesión. No inicies otro retiro.</p>' +
      (ownError ? '<p class="error-texto">' + esc(ownError) + '</p>' : '') +
      actionButton('query-weight', 'Consultar sesión', !busy);
  }
  const live = Date.now() - ownedAt < 3000 && !ownError;
  const labels = {
    esperando_referencia: 'Espera la referencia', retirando: 'Puedes retirar el material',
    listo_para_confirmar: capture ? 'Cambio de carga detectado' : 'Cantidad calculada',
    requiere_revision: 'Revisa la operación',
    confirmado: 'Consultando el comprobante', cancelado: 'Sesión cancelada'
  };
  const instructions = {
    esperando_referencia: 'No retires piezas ni toques la plataforma hasta que termine esta lectura.',
    retirando: 'Retira únicamente este material. Deja los recipientes apoyados y espera a que la lectura se estabilice.',
    listo_para_confirmar: capture ? 'Cuenta e introduce las piezas que retiraste.' :
      'Comprueba que terminaste de retirar y revisa la cantidad calculada.',
    requiere_revision: 'No se registrará una cantidad nueva mientras la operación requiera revisión. Sigue la indicación del sistema.',
    confirmado: 'El servidor ha cerrado la operación. Se está recuperando su comprobante.',
    cancelado: 'No se descontaron piezas.'
  };
  const quantity = owned.estado === 'listo_para_confirmar' && Number.isSafeInteger(owned.cantidad) &&
    owned.cantidad > 0 && live ? String(owned.cantidad) : '—';
  let html = prefix + '<div class="estado-pesaje estado-' + owned.estado + '">' +
    '<h3>' + labels[owned.estado] + '</h3><p>' + instructions[owned.estado] + '</p>' +
    (owned.mensaje ? '<p class="nota">' + esc(owned.mensaje) + '</p>' : '') + '</div>';
  if (!capture) html += '<div class="cantidad-calculada"><span>Piezas calculadas</span><output id="cantidadCalculada">' +
    quantity + '</output><span>La cantidad la determina el servidor.</span></div>';
  html += '<dl class="lecturas">' + (finite(owned.gramosRetirados) ?
    '<div><dt>Variación de masa</dt><dd>' + (live ? formatted(owned.gramosRetirados, ' g') : '—') + '</dd></div>' : '') +
    '<div><dt>Variación de la lectura</dt><dd>' +
    (live ? formatted(owned.deltaCuentas, ' cuentas') : '—') + '</dd></div></dl>';
  if (!live) html += '<p class="error-texto">' + esc(ownError ||
    'La sesión no tiene una respuesta reciente. Espera antes de confirmar.') + '</p>';
  if (weightPending.pendingAction) {
    const confirming = weightPending.pendingAction === 'confirmar';
    html += '<div class="alerta"><p>El resultado de la ' + (confirming ? 'confirmación' : 'cancelación') +
      ' está pendiente. Consulta la misma sesión antes de hacer otra operación.</p>' +
      actionButton('query-weight', 'Consultar resultado', !busy) +
      actionButton('retry-weight-action', confirming ? 'Reintentar la misma confirmación' :
        'Reintentar la misma cancelación', fresh() && !busy) + '</div>';
  } else if (!TERMINAL.has(owned.estado)) {
    if (!capture) html += actionButton('confirm-weight', 'Confirmar retiro',
      fresh() && live && !busy && owned.estado === 'listo_para_confirmar' &&
      Number.isSafeInteger(owned.cantidad) && owned.cantidad > 0,
      'data-revision="' + owned.revision + '"');
    html += actionButton('cancel-weight', 'Cancelar y revisar material', fresh() && live && !busy,
        'class="btn-secundario"');
  } else html += actionButton('query-weight', 'Consultar resultado', !busy);
  return html;
}
function updateUI() {
  buildLayout();
  connection.textContent = !fresh() ? 'Servidor sin conexión reciente · operaciones bloqueadas' :
    'Inventario conectado · MQTT ' + (hardware.broker ? 'conectado' : 'sin conexión') +
    ' · ESP32 ' + (hardware.esp32 ? 'con telemetría reciente' : 'sin conexión reciente');
  for (const product of products) {
    const stock = main.querySelector('[data-stock="' + product.id + '"]');
    if (stock) stock.textContent = product.cantidad;
    const state = fresh() && hardware.esp32 && Array.isArray(hardware.leds) &&
      typeof hardware.leds[product.led - 1] === 'boolean' ? hardware.leds[product.led - 1] : null;
    const label = main.querySelector('[data-led-state="' + product.id + '"]');
    if (label) label.textContent = state === null ? 'Estado LED desconocido' :
      'Firmware informa: LED ' + (state ? 'encendido' : 'apagado');
    const button = main.querySelector('[data-led="' + product.id + '"]');
    if (button) {
      const active = activeSession();
      const reserved = active && weightProduct(product.id) && active.producto !== product.id;
      button.disabled = !fresh() || state === null || busy || hardware.comandoPendiente || !!reserved;
      button.textContent = reserved ? 'Plataforma ocupada' :
        state === null ? 'LED sin conexión' : state ? 'Apagar LED' : 'Encender LED';
      button.classList.toggle('led-encendido', state === true);
    }
  }
  const selected = products.find(p => p.id === currentId());
  if (selected && weightProduct(selected.id)) panel('pesajeProducto', weightPanelHtml(selected));
  const captureForm = document.querySelector('#capturaPesaje');
  if (captureForm && selected) {
    captureForm.hidden = owned?.producto !== selected.id || owned.conteo !== 'captura' ||
      owned.estado !== 'listo_para_confirmar' || !!weightPending?.pendingAction;
    captureForm.querySelector('input').max = selected.cantidad;
    captureForm.querySelector('button').disabled = busy || !fresh() || !!ownError || Date.now() - ownedAt >= 3000;
    if (!weightPending) captureForm.querySelector('input').value = '';
  }
  const manualForm = document.querySelector('#retiroManual');
  if (manualForm && selected) {
    manualForm.querySelector('button').disabled = !fresh() || busy || !!manualPending || selected.cantidad < 1;
    manualForm.querySelector('input').max = selected.cantidad;
  }
  paintGlobal();
  const telemetry = fresh() && hardware.esp32 ? hardware.telemetria : null;
  const movement = typeof telemetry?.movimiento === 'boolean' ?
    (telemetry.movimiento ? 'Movimiento detectado' : 'Sin movimiento') : 'Sin datos recientes';
  const mass = telemetry ? weighing.plataforma : null;
  const calibrated = mass?.calibrada === true;
  const counts = telemetry?.sensorListo ? telemetry.lectura : null;
  const load = telemetry?.sensorListo ? calibrated ? formatted(mass.gramosDesdeTara, ' g') :
    formatted(counts, ' cuentas') : 'Sin datos recientes';
  panel('sensores', '<div><h2>Movimiento</h2><p class="dato-sensor">' + movement +
    '</p><p class="nota">Sensor PIR de la fila superior</p></div><div><h2>' +
    (calibrated ? 'Masa respecto a la tara' : 'Carga respecto a la tara') + '</h2><p class="dato-sensor">' + load +
    '</p><p class="nota">HX711 de la plataforma inferior</p></div>');
}

function friendlyError(error) {
  const code = String(error?.code || '');
  if (/PROFILE|PERFIL|EQUIVALENCIA|MASS_REQUIRED|MASA_UNITARIA/.test(code))
    return 'Falta configurar la equivalencia del material de este contenedor.';
  const known = {
    PLATAFORMA_OCUPADA: 'La plataforma inferior ya tiene una operación en curso.',
    LIBERANDO_PLATAFORMA: 'La plataforma está terminando la operación anterior. Espera un momento y consulta el mismo inicio.',
    SCALE_BUSY: 'La plataforma inferior ya tiene una operación en curso.',
    CANDIDATO_CAMBIO: 'La lectura cambió. Revisa la nueva cantidad antes de confirmar.',
    STALE_REVISION: 'La lectura cambió. Revisa la nueva cantidad antes de confirmar.',
    SENSOR_NO_DISPONIBLE: 'No hay lecturas recientes del sensor. Conserva el material y espera la conexión.',
    EXISTENCIAS_INSUFICIENTES: 'Las existencias actuales no alcanzan para este retiro.',
    CANTIDAD_AMBIGUA: 'La lectura todavía no permite determinar una cantidad. Espera sin tocar la plataforma.'
  };
  if (known[code]) return known[code];
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error instanceof TypeError)
    return 'No se recibió respuesta del servidor. Consulta el resultado antes de repetir la operación.';
  return error?.message || 'No se pudo completar la operación.';
}
async function request(path, {method = 'GET', body, token, timeout = 7000} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['X-PickSense-Owner'] = token;
    const response = await fetch(path, {method, headers, cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal});
    let data;
    try { data = await response.json(); } catch {
      const error = new Error('El servidor no devolvió una respuesta válida. Consulta el estado de la operación.');
      error.status = response.status;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(typeof data?.message === 'string' ? data.message : 'Operación rechazada.');
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return data;
  } finally { clearTimeout(timer); }
}
function definitiveRejection(error) {
  return error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);
}
async function refresh() {
  if (snapshotPromise) { snapshotAgain = true; return snapshotPromise; }
  snapshotPromise = (async () => {
    try {
      const data = await request('/api/snapshot', {timeout: 5000});
      if (!Array.isArray(data?.productos) || !data.hardware ||
        data.productos.some(p => !validProduct(p.id))) throw new Error('Respuesta de inventario inválida.');
      products = data.productos;
      hardware = data.hardware;
      weighing = data.pesaje || {activa: null, perfiles: {}};
      available = true;
      lastData = Date.now();
    } catch { available = false; }
    finally { updateUI(); }
  })();
  try { await snapshotPromise; } finally {
    snapshotPromise = null;
    if (snapshotAgain) { snapshotAgain = false; void refresh(); }
  }
}
function completeWeight(session) {
  if (session.estado === 'confirmado' && (!session.movimiento ||
    session.movimiento.producto !== session.producto ||
    !Number.isSafeInteger(session.movimiento.retiradas) || session.movimiento.retiradas <= 0 ||
    !Number.isSafeInteger(session.movimiento.restante) || session.movimiento.restante < 0)) {
    message('La sesión está confirmada. Espera mientras se consulta su comprobante; no registres otra operación.');
    return;
  }
  lastReceipt = session;
  message(session.estado === 'confirmado' ?
    'Retiro guardado: ' + session.movimiento.retiradas + ' piezas de ' +
      productName(session.producto) + '. Puedes consultar el movimiento en el historial.' :
    'Sesión cancelada. No se descontaron piezas.');
  if (!document.getElementById('recibo')) {
    const target = document.createElement('section');
    target.id = 'recibo';
    target.setAttribute('aria-live', 'polite');
    main.prepend(target);
  }
  panel('recibo', receiptHtml());
  removePending(WEIGHT_KEY);
  weightPending = null;
  owned = null;
  ownedAt = 0;
  ownError = '';
  ownEpoch += 1;
  updateUI();
  void refresh();
}
function acceptSession(data) {
  if (!weightPending || !validUuid(data?.id) || data.producto !== weightPending.producto ||
    !STATES.has(data.estado) || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
    (weightPending.id && weightPending.id !== data.id)) throw new Error('No se pudo reconocer la respuesta de esta sesión.');
  if (!weightPending.id) {
    weightPending = {...weightPending, id: data.id};
    savePending(WEIGHT_KEY, weightPending);
  }
  owned = data;
  ownedAt = Date.now();
  ownError = '';
  if (TERMINAL.has(data.estado)) completeWeight(data);
  else updateUI();
}
async function loadOwnSession(force = false) {
  if (ownPromise) {
    await ownPromise;
    if (force) return loadOwnSession(false);
    return;
  }
  if (!weightPending?.id) return;
  const record = weightPending;
  const epoch = ownEpoch;
  ownPromise = (async () => {
    try {
      const data = await request('/api/pesajes/' + record.id, {token: record.ownerToken, timeout: 5000});
      if (weightPending?.id === record.id && epoch === ownEpoch) acceptSession(data);
    } catch (error) {
      if (weightPending?.id === record.id && epoch === ownEpoch) {
        ownError = friendlyError(error);
        updateUI();
      }
    }
  })();
  try { await ownPromise; } finally { ownPromise = null; }
}
async function startWeight(retry = false) {
  if (busy || !fresh()) return;
  if (!retry) {
    const product = products.find(p => p.id === currentId());
    if (!product || !weightProduct(product.id) || weightPending || activeSession() ||
      !weighing.perfiles?.[product.id]?.disponible || !scaleReady() || product.cantidad < 1) return;
    const record = {requestId: uuid(), producto: product.id, ownerToken: randomHex(32),
      id: null, pendingAction: null};
    if (!savePending(WEIGHT_KEY, record)) return;
    weightPending = record;
    lastReceipt = null;
  }
  if (!weightPending || weightPending.id) return;
  busy = true;
  ownEpoch += 1;
  updateUI();
  try {
    const data = await request('/api/pesajes', {method: 'POST', timeout: 12000, body: {
      requestId: weightPending.requestId, producto: weightPending.producto, ownerToken: weightPending.ownerToken
    }});
    ownEpoch += 1;
    acceptSession(data);
    if (weightPending) message('Sesión iniciada. Espera la referencia antes de retirar material.');
  } catch (error) {
    if (definitiveRejection(error)) {
      removePending(WEIGHT_KEY);
      weightPending = null;
      owned = null;
    }
    message(friendlyError(error) + (weightPending ?
      ' Conservamos el mismo inicio para consultar o reintentar su resultado.' : ''));
  } finally {
    busy = false;
    updateUI();
    void refresh();
    if (weightPending?.id) void loadOwnSession(true);
  }
}
async function sendWeightAction() {
  if (!weightPending?.id || !weightPending.pendingAction) return;
  const record = weightPending;
  const action = record.pendingAction;
  ownEpoch += 1;
  try {
    const body = action === 'confirmar' ? {revision: record.pendingRevision} : {materialRevisado: true};
    if (action === 'confirmar' && Number.isSafeInteger(record.pendingQuantity)) body.cantidad = record.pendingQuantity;
    const data = await request('/api/pesajes/' + record.id + '/' + action,
      {method: 'POST', body, token: record.ownerToken, timeout: 12000});
    ownEpoch += 1;
    acceptSession(data);
  } catch (error) {
    ownEpoch += 1;
    if (weightPending?.id === record.id && definitiveRejection(error)) {
      weightPending = {...weightPending, pendingAction: null, pendingRevision: null, pendingQuantity: undefined};
      savePending(WEIGHT_KEY, weightPending);
    }
    message(friendlyError(error) + (weightPending?.pendingAction ?
      ' Conservamos esta operación para recuperar el resultado.' : ''));
    await loadOwnSession(true);
  }
}
async function confirmWeight(revision, capturedCount) {
  if (busy || !fresh() || !weightPending?.id || weightPending.pendingAction ||
    ownError || Date.now() - ownedAt >= 3000 || owned?.estado !== 'listo_para_confirmar' ||
    owned.revision !== revision) return;
  const capture = owned.conteo === 'captura';
  const count = capture ? capturedCount : owned.cantidad;
  if (!Number.isSafeInteger(count) || count < 1) return;
  if (!confirm('¿Terminaste de retirar ' + productName(owned.producto) +
    '? Confirma el retiro de ' + count + ' piezas.')) return;
  busy = true;
  updateUI();
  try {
    await loadOwnSession(true);
    if (!weightPending || ownError || Date.now() - ownedAt >= 3000 ||
      owned?.estado !== 'listo_para_confirmar' || owned.revision !== revision || (!capture && owned.cantidad !== count)) {
      message('La lectura cambió o no está disponible. Revisa el resultado actual antes de confirmar.');
      return;
    }
    const record = {...weightPending, pendingAction: 'confirmar', pendingRevision: revision,
      pendingQuantity: capture ? count : undefined};
    if (!savePending(WEIGHT_KEY, record)) return;
    weightPending = record;
    await sendWeightAction();
  } finally { busy = false; updateUI(); void refresh(); }
}
async function cancelWeight() {
  if (busy || !fresh() || !weightPending?.id || weightPending.pendingAction ||
    !owned || TERMINAL.has(owned.estado)) return;
  if (!confirm('Cancelar no descuenta piezas. ¿Ya devolviste cualquier material que retiraste y revisaste que el ' +
    'contenido de los recipientes y el inventario coinciden? Cancela solo después de revisar el material.')) return;
  busy = true;
  updateUI();
  try {
    await loadOwnSession(true);
    if (!weightPending || !owned || TERMINAL.has(owned.estado) || ownError) return;
    const record = {...weightPending, pendingAction: 'cancelar', pendingRevision: null};
    if (!savePending(WEIGHT_KEY, record)) return;
    weightPending = record;
    await sendWeightAction();
  } finally { busy = false; updateUI(); void refresh(); }
}
async function retryWeightAction() {
  if (busy || !fresh() || !weightPending?.pendingAction) return;
  busy = true;
  updateUI();
  try {
    // Un commit ya persistido se recupera por GET antes de reintentar.
    await loadOwnSession(true);
    if (weightPending?.pendingAction && owned && !TERMINAL.has(owned.estado) && !ownError)
      await sendWeightAction();
  } finally { busy = false; updateUI(); void refresh(); }
}
async function sendManual() {
  if (busy || !manualPending || !fresh()) return;
  busy = true;
  updateUI();
  try {
    const result = await request('/api/productos/' + manualPending.id + '/retiros',
      {method: 'POST', body: manualPending.body, timeout: 12000});
    removePending(MANUAL_KEY);
    manualPending = null;
    message('Retiro ' + (result.repetida ? 'ya registrado' : 'guardado') + ': ' +
      result.retiradas + ' piezas de ' + productName(result.producto) + '. ' + (result.led || ''));
    const input = document.querySelector('#cantidad');
    if (input) input.value = '';
  } catch (error) {
    if (definitiveRejection(error)) { removePending(MANUAL_KEY); manualPending = null; }
    message(friendlyError(error) + (manualPending ?
      ' Usa «Consultar o reintentar» para recuperar el mismo retiro.' : ''));
  } finally { busy = false; updateUI(); void refresh(); }
}

main.addEventListener('submit', async event => {
  if (!['retiroManual', 'capturaPesaje'].includes(event.target.id)) return;
  event.preventDefault();
  if (event.target.id === 'capturaPesaje') {
    const count = Number(event.target.querySelector('input').value);
    const product = products.find(p => p.id === currentId());
    if (!product || product.id !== owned?.producto || owned.conteo !== 'captura' ||
      !Number.isSafeInteger(count) || count < 1 || count > product.cantidad) {
      message('Revisa la cantidad y las existencias disponibles.');
      return;
    }
    return confirmWeight(owned.revision, count);
  }
  if (busy || manualPending || !fresh()) return;
  const product = products.find(p => p.id === currentId());
  if (!product || !/^C0[4-6]$/.test(product.id)) return;
  const amount = Number(document.querySelector('#cantidad').value);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > product.cantidad) {
    message('Revisa la cantidad y las existencias disponibles.');
    return;
  }
  if (!confirm('¿Registrar el retiro real de ' + amount + ' piezas de ' + product.nombre + '?')) return;
  const record = {id: product.id, body: {requestId: uuid(), cantidad: amount, modo: 'manual'}};
  if (!savePending(MANUAL_KEY, record)) return;
  manualPending = record;
  await sendManual();
});
main.addEventListener('click', async event => {
  const control = event.target.closest('button');
  if (!control || control.disabled) return;
  const action = control.dataset.action;
  if (action === 'start-weight') return startWeight();
  if (action === 'retry-start') return startWeight(true);
  if (action === 'confirm-weight') return confirmWeight(Number(control.dataset.revision));
  if (action === 'cancel-weight') return cancelWeight();
  if (action === 'retry-weight-action') return retryWeightAction();
  if (action === 'query-weight') return loadOwnSession(true);
  if (action === 'retry-manual') return sendManual();
  if (!control.dataset.led || busy || !fresh()) return;
  const product = products.find(p => p.id === control.dataset.led);
  if (!product || !hardware.esp32 || !Array.isArray(hardware.leds) ||
    typeof hardware.leds[product.led - 1] !== 'boolean') return;
  busy = true;
  updateUI();
  try {
    await request('/api/productos/' + product.id + '/led',
      {method: 'POST', body: {encendido: !hardware.leds[product.led - 1]}, timeout: 12000});
    message('Estado recibido del firmware.');
  } catch (error) { message(friendlyError(error)); }
  finally { busy = false; updateUI(); void refresh(); }
});
function connect() {
  clearTimeout(reconnectTimer);
  socket = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/ws');
  socket.addEventListener('message', () => void refresh());
  socket.addEventListener('close', () => { reconnectTimer = setTimeout(connect, 2000); });
  socket.addEventListener('error', () => socket.close());
}
if (/^#C0[1-6]$/.test(location.hash)) location.replace('/producto/' + location.hash.slice(1));
void refresh();
void loadOwnSession();
connect();
setInterval(() => void refresh(), 5000);
setInterval(() => { void loadOwnSession(); updateUI(); }, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { void refresh(); void loadOwnSession(true); }
});
