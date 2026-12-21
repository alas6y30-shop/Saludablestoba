/**
 * TOBÁ · COBRO EN LÍNEA CON WOMPI (Apps Script)
 * La tienda (saludablestoba.shop) pide aquí el enlace de pago. Este script:
 *  1. Lee precios reales de tienda.json (el cliente no puede cambiar el precio).
 *  2. Calcula el total con envío, crea una referencia y la firma de integridad.
 *  3. Guarda el pedido en la hoja "TOBÁ - Registro de pedidos", pestaña "Pagos Wompi", como PENDIENTE.
 *  4. Recibe los eventos de Wompi, marca el pedido APPROVED/DECLINED y le avisa por correo.
 *
 * PASOS (una sola vez)
 * 1. Abra la hoja "TOBÁ - Registro de pedidos" > Extensiones > Apps Script. Pegue este archivo.
 * 2. Configuración del proyecto > Propiedades del script. Agregue (de Wompi > Desarrolladores, PRODUCCIÓN):
 *      WOMPI_PUBLIC_KEY        = pub_prod_...
 *      WOMPI_INTEGRITY_SECRET  = prod_integrity_...
 *      WOMPI_EVENTS_SECRET     = prod_events_...
 * 3. Ejecute una vez la función probar() y acepte los permisos. En el registro debe salir un enlace de checkout.
 * 4. Implementar > Nueva implementación > Aplicación web. Ejecutar como: Yo. Acceso: Cualquier persona.
 *    Copie la URL (termina en /exec).
 * 5. En Wompi > Desarrolladores > URL de eventos (producción): pegue esa misma URL.
 * 6. Pásele la URL a Claude para ponerla en tienda.json ("wompi_url"). Debe haber también "envio_fijo".
 */

var CONFIG = {
  TIENDA_JSON: 'https://saludablestoba.shop/tienda.json',
  REDIRECT: 'https://saludablestoba.shop/gracias.html',
  CHECKOUT: 'https://checkout.wompi.co/p/',
  HOJA: 'Pagos Wompi',
  AVISAR_A: ['alas6y30@gmail.com'],
  MAX_UNIDADES: 50
};
var ENCABEZADOS = ['Fecha', 'Referencia', 'Estado', 'Cliente', 'Celular', 'Correo', 'Ciudad', 'Dirección',
  'Productos', 'Subtotal', 'Envío', 'Total', 'ID transacción Wompi', 'Medio de pago', 'Actualizado'];

/** La tienda llama aquí para obtener el enlace de pago. Responde JSON {url} o {error}. */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    var props = PropertiesService.getScriptProperties();
    var llave = props.getProperty('WOMPI_PUBLIC_KEY'), secreto = props.getProperty('WOMPI_INTEGRITY_SECRET');
    if (!llave || !secreto) { return json_({ error: 'Wompi no está configurado' }); }
    ['nombre', 'tel', 'ciudad', 'dir', 'items'].forEach(function (k) {
      if (!String(p[k] || '').trim()) { throw new Error('Falta ' + k); }
    });
    var tienda = tienda_();
    if (typeof tienda.envio_fijo !== 'number') { throw new Error('Falta envio_fijo en tienda.json'); }
    var porId = {};
    tienda.productos.forEach(function (x) { porId[x.id] = x; });
    var lineas = [], subtotal = 0;
    String(p.items).split(',').forEach(function (par) {
      var a = par.split(':'), x = porId[a[0]], n = parseInt(a[1], 10);
      if (!x || !(n >= 1 && n <= CONFIG.MAX_UNIDADES)) { throw new Error('Producto inválido: ' + par); }
      subtotal += x.v * n;
      lineas.push(n + ' x ' + x.n + ' (' + x.p + ')');
    });
    var total = subtotal + tienda.envio_fijo;
    var centavos = Math.round(total * 100);
    var ref = 'TOBA-' + Utilities.formatDate(new Date(), 'America/Bogota', 'yyMMdd-HHmmss') + '-' +
      Math.random().toString(36).slice(2, 6).toUpperCase();
    var firma = sha256_(ref + centavos + 'COP' + secreto);

    hoja_().appendRow([new Date(), ref, 'PENDIENTE', limpio_(p.nombre), limpio_(p.tel), limpio_(p.correo),
      limpio_(p.ciudad), limpio_(p.dir), lineas.join('\n'), subtotal, tienda.envio_fijo, total, '', '', new Date()]);

    var tel = String(p.tel).replace(/\D/g, '').replace(/^57(?=3\d{9}$)/, '');
    var q = {
      'public-key': llave, 'currency': 'COP', 'amount-in-cents': centavos, 'reference': ref,
      'signature:integrity': firma, 'redirect-url': CONFIG.REDIRECT,
      'customer-data:full-name': limpio_(p.nombre).slice(0, 80)
    };
    if (/^3\d{9}$/.test(tel)) { q['customer-data:phone-number'] = tel; q['customer-data:phone-number-prefix'] = '+57'; }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(p.correo || ''))) { q['customer-data:email'] = String(p.correo).trim(); }
    var url = CONFIG.CHECKOUT + '?' + Object.keys(q).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(q[k]);
    }).join('&');
    return json_({ url: url, referencia: ref });
  } catch (err) {
    return json_({ error: String(err.message || err) });
  }
}

/** Wompi llama aquí cada vez que cambia el estado de un pago. */
function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var cuerpo = JSON.parse(e.postData.contents);
    if (!firmaValida_(cuerpo, PropertiesService.getScriptProperties().getProperty('WOMPI_EVENTS_SECRET'))) {
      return ContentService.createTextOutput('firma invalida');
    }
    if (cuerpo.event !== 'transaction.updated') { return ContentService.createTextOutput('ignorado'); }
    var tx = cuerpo.data.transaction;
    var hoja = hoja_(), datos = hoja.getDataRange().getValues();
    for (var i = 1; i < datos.length; i++) {
      if (datos[i][1] !== tx.reference) { continue; }
      var esperado = Math.round(Number(datos[i][11]) * 100);
      var estado = tx.status;
      if (estado === 'APPROVED' && Number(tx.amount_in_cents) !== esperado) { estado = 'REVISAR: monto distinto'; }
      hoja.getRange(i + 1, 3).setValue(estado);
      hoja.getRange(i + 1, 13, 1, 3).setValues([[tx.id, tx.payment_method_type || '', new Date()]]);
      if (estado === 'APPROVED' || estado.indexOf('REVISAR') === 0) { avisar_(datos[i], estado, tx); }
      return ContentService.createTextOutput('ok');
    }
    return ContentService.createTextOutput('referencia no encontrada');
  } finally {
    lock.releaseLock();
  }
}

function avisar_(fila, estado, tx) {
  var cuerpo = 'Estado: ' + estado + '\nReferencia: ' + fila[1] + '\nCliente: ' + fila[3] + '\nCelular: ' + fila[4] +
    '\nCiudad: ' + fila[6] + '\nDirección: ' + fila[7] + '\n\nProductos:\n' + fila[8] + '\n\nTotal: $' + fila[11] +
    ' (envío $' + fila[10] + ')\nTransacción Wompi: ' + tx.id + ' · ' + (tx.payment_method_type || '');
  var para = [Session.getEffectiveUser().getEmail()].concat(CONFIG.AVISAR_A).filter(function (x, i, a) {
    return x && a.indexOf(x) === i; }).join(',');
  MailApp.sendEmail(para, 'Tobá: nuevo pago ' + estado + ' · ' + fila[3], cuerpo);
}

/** Prueba: crea un enlace de checkout con el primer producto (deja una fila PENDIENTE de prueba). */
function probar() {
  var t = tienda_();
  var r = doGet({ parameter: { items: t.productos[0].id + ':1', nombre: 'Prueba Tobá', tel: '3000000000',
    ciudad: 'Bogotá', dir: 'Prueba' } });
  Logger.log(r.getContent());
}

function tienda_() {
  var cache = CacheService.getScriptCache(), c = cache.get('tienda');
  if (c) { return JSON.parse(c); }
  var txt = UrlFetchApp.fetch(CONFIG.TIENDA_JSON + '?t=' + Date.now()).getContentText();
  cache.put('tienda', txt, 300);
  return JSON.parse(txt);
}

function hoja_() {
  var libro = SpreadsheetApp.getActiveSpreadsheet();
  var h = libro.getSheetByName(CONFIG.HOJA);
  if (!h) { h = libro.insertSheet(CONFIG.HOJA); h.appendRow(ENCABEZADOS); h.setFrozenRows(1); }
  return h;
}

function firmaValida_(cuerpo, secreto) {
  if (!cuerpo.signature || !secreto) { return false; }
  var texto = (cuerpo.signature.properties || []).map(function (ruta) {
    var v = cuerpo.data;
    ruta.split('.').forEach(function (k) { v = (v === null || v === undefined) ? '' : v[k]; });
    return (v === null || v === undefined) ? '' : String(v);
  }).join('') + String(cuerpo.timestamp) + secreto;
  return sha256_(texto) === String(cuerpo.signature.checksum).toLowerCase();
}

function sha256_(texto) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, texto, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function limpio_(s) { return String(s || '').replace(/^[=+\-@]/, "'").slice(0, 300); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
