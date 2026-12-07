'use strict';
let loading = false;
const massFormat = new Intl.NumberFormat('es-MX', {maximumFractionDigits: 2});
const origins = {
  peso: 'Sensor de peso',
  manual: 'Captura manual',
  predeterminado: 'Cantidad configurada (registro anterior)'
};
async function load() {
  if (loading) return;
  loading = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch('/api/historial', {cache: 'no-store', signal: controller.signal});
    if (!response.ok) throw new Error('Consulta rechazada');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Respuesta inválida');
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const tr = document.createElement('tr');
      const date = new Date(row.fecha);
      const counts = row.evidencia?.deltaCounts;
      const load = Number.isFinite(row.gramosRetirados) ? massFormat.format(Math.abs(row.gramosRetirados)) + ' g' :
        Number.isFinite(counts) ? massFormat.format(Math.abs(counts)) + ' cuentas' : '—';
      const source = row.modo === 'manual' && row.sesionPesaje ? 'Captura manual con HX711' : origins[row.modo] || row.modo;
      const values = [Number.isNaN(date.getTime()) ? 'Fecha no disponible' : date.toLocaleString('es-MX'),
        row.producto, row.cantidad, load, source, row.restante];
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      fragment.append(tr);
    }
    document.querySelector('#filas').replaceChildren(fragment);
    document.querySelector('#estado').textContent = rows.length ?
      'Movimientos guardados en el inventario compartido.' : 'Todavía no hay retiros registrados.';
  } catch {
    document.querySelector('#estado').textContent =
      'No se pudo actualizar el historial. Los datos mostrados pueden no ser recientes; se volverá a consultar.';
  } finally {
    clearTimeout(timer);
    loading = false;
  }
}
void load();
setInterval(load, 5000);
