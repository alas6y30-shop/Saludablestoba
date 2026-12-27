/**
 * TOBÁ · PAGO DEL CARRITO CON WOMPI (Apps Script)
 * La tienda (saludablestoba.shop) envía aquí el carrito. Este script:
 *  1. Lee los precios reales de tienda.json y calcula el total (el navegador no decide el precio).
 *  2. Crea una referencia y la firma de integridad, y devuelve el enlace de Wompi con el total ya puesto.
 *  3. Guarda el pedido en la hoja "TOBÁ - Registro de pedidos", pestaña "Pagos Wompi", como PENDIENTE.
 *  4. Recibe los eventos de Wompi, marca el pedido APPROVED/DECLINED y le avisa por correo.
 *
 * PASOS (una sola vez)
 * 1. Abra la hoja "TOBÁ - Registro de pedidos" > Extensiones > Apps Script. Borre lo que haya y pegue este archivo. Guarde.
 * 2. Configuración del proyecto (engranaje) > Propiedades del script > Agregar propiedad del script:
 *      WOMPI_PUBLIC_KEY        = llave pública de PRODUCCIÓN (pub_prod_...)
 *      WOMPI_INTEGRITY_SECRET  = secreto de integridad de PRODUCCIÓN (prod_integrity_...)
 *    Se copian en comercios.wompi.co > Desarrolladores. Estas llaves solo van aquí: nunca en la página ni en un chat.
 * 3. Implementar > Nueva implementación > Aplicación web. Ejecutar como: Yo. Quién tiene acceso: Cualquier usuario.
 *    Autorice los permisos y copie la URL de la aplicación web (termina en /exec). Esa URL no es secreta.
 * 4. Pásele la URL a Claude, que la pone en tienda.json ("wompi_url").
 * NO cambie la URL de eventos en Wompi: el comercio la usa para otro negocio. Los pagos se ven en el panel de Wompi.
 *
 * Carrito: items = "momentos:2,bano:1,espuma.1:3"  (id del kit o id.posición de la pieza : cantidad; con piezas a elección, id!opción!opción)
 * Entrega: entrega=domicilio|recoger. Valor y tope en tienda.json "domicilio": {"valor":12000,"gratis_desde":50000}.
 *   Desde el tope, domicilio gratis en Bogotá; por debajo, domicilio suma el valor y recoger es $0.
 */

var CONFIG = {
  TIENDA_JSON: 'https://saludablestoba.shop/tienda.json',
  REDIRECT: 'https://saludablestoba.shop/gracias.html',
  CHECKOUT: 'https://checkout.wompi.co/p/',
  HOJA: 'Pagos Wompi',
  AVISAR_A: [],
  MAX_UNIDADES: 50,
  VERSION: '2026-12-27-2'
};
var ENCABEZADOS = ['Fecha', 'Referencia', 'Estado', 'Cliente', 'Celular', 'Correo', 'Ciudad', 'Dirección',
  'Productos', 'Subtotal', 'Envío', 'Total', 'ID transacción Wompi', 'Medio de pago', 'Actualizado'];

/** La tienda llama aquí para obtener el enlace de pago. Responde JSON {url} o {error}. */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (p.version) { return json_({ version: CONFIG.VERSION }); }
    var props = PropertiesService.getScriptProperties();
    var llave = props.getProperty('WOMPI_PUBLIC_KEY'), secreto = props.getProperty('WOMPI_INTEGRITY_SECRET');
    if (!llave || !secreto) { return json_({ error: 'Wompi no está configurado' }); }
    var recoger = String(p.entrega || '') === 'recoger';
    (recoger ? ['nombre', 'tel', 'items'] : ['nombre', 'tel', 'dir', 'items']).forEach(function (k) {
      if (!String(p[k] || '').trim()) { throw new Error('Falta ' + k); }
    });
    var tienda = tienda_();
    var porId = {};
    (tienda.kits || []).forEach(function (x) { porId[x.id] = x; });
    var lineas = [], subtotal = 0, piezas = {};
    String(p.items).split(',').slice(0, 40).forEach(function (par) {
      var a = par.split(':'), n = parseInt(a[1], 10), op = String(a[0]).split('!'), ids = op[0].split('.'), k = porId[ids[0]], precio, nombre;
      if (!k || k.falta || !(n >= 1 && n <= CONFIG.MAX_UNIDADES)) { throw new Error('Producto inválido: ' + par); }
      if (ids.length === 1) {
        if (typeof k.precio !== 'number') { throw new Error('Producto sin precio: ' + par); }
        precio = k.precio; nombre = (k.unidad && k.unidad[0]) || k.nombre;
        if (k.elige) {
          var elegidos = op.slice(1).map(function (j) { return k.elige.de[parseInt(j, 10)]; }).filter(Boolean);
          if (elegidos.length !== k.elige.n) { throw new Error('Falta elegir en ' + nombre); }
          nombre += ' (' + elegidos.join(' y ') + ')';
        }
      } else {
        var c = (k.contenido || [])[parseInt(ids[1], 10)];
        if (!c || typeof c.p !== 'number') { throw new Error('Producto sin precio: ' + par); }
        precio = c.p; nombre = k.nombre + ' · ' + c.t;
        var q = piezas[k.id] = piezas[k.id] || {}, pos = parseInt(ids[1], 10);
        q[pos] = (q[pos] || 0) + n;
      }
      subtotal += precio * n;
      lineas.push(n + ' x ' + nombre + ' ($' + precio + ')');
    });
    if (!lineas.length) { throw new Error('Carrito vacío'); }
    Object.keys(piezas).forEach(function (id) {
      var d = descuentoKit_(porId[id], piezas[id]);
      if (d) { subtotal -= d; lineas.push('Descuento ' + porId[id].nombre + ' (-$' + d + ')'); }
    });
    if (tienda.obsequio) { lineas.push('Obsequio: ' + tienda.obsequio.t); }
    var dom = tienda.domicilio || {}, envio = 0;
    if (recoger) { lineas.push('Entrega: RECOGER (coordinar lugar por WhatsApp)'); }
    else {
      if (typeof dom.valor !== 'number' || typeof dom.gratis_desde !== 'number') { throw new Error('Falta domicilio en tienda.json'); }
      envio = subtotal >= dom.gratis_desde ? 0 : dom.valor;
      lineas.push('Entrega: DOMICILIO en Bogotá ' + (envio ? '($' + envio + ')' : '(gratis)'));
    }
    var total = subtotal + envio;
    if (p.total && Number(p.total) !== total) { throw new Error('El total cambió: $' + total); }
    var centavos = Math.round(total * 100);
    var ref = 'TOBA-' + Utilities.formatDate(new Date(), 'America/Bogota', 'yyMMdd-HHmmss') + '-' +
      Math.random().toString(36).slice(2, 6).toUpperCase();
    var firma = sha256_(ref + centavos + 'COP' + secreto);

    hoja_().appendRow([new Date(), ref, 'PENDIENTE', limpio_(p.nombre), limpio_(p.tel), limpio_(p.correo),
      limpio_(p.ciudad || 'Bogotá'), recoger ? 'RECOGER' : limpio_(p.dir), lineas.join('\n'), subtotal, envio, total, '', '', new Date()]);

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
    return json_({ url: url, referencia: ref, total: total });
  } catch (err) {
    return json_({ error: String(err.message || err) });
  }
}

// Unidades de un tamaño mayor ("cubre") que valen como la pieza de la posición i del kit completo.
function cubiertas_(k, q, i) {
  return k.contenido.reduce(function (s, c, j) { return s + (c.cubre && c.de === i ? q[j] || 0 : 0); }, 0);
}

/** Descuento de un kit que arma el cliente. q = {posición: cantidad}. Mantener igual que descuentoKit en index.html. */
function descuentoKit_(k, q) {
  if (!k.descuento) { return 0; }
  var suma = 0, bruto = 0, unidades = 0, juegos = Infinity, pct = 0;
  k.contenido.forEach(function (c, i) {
    var n = q[i] || 0;
    bruto += c.p * n; unidades += n;
    if (c.extra) { return; }
    suma += c.p;
    juegos = Math.min(juegos, n + cubiertas_(k, q, i));
  });
  k.descuento.tramos.forEach(function (t) { if (unidades >= t[0]) { pct = t[1]; } });
  return juegos * (suma - k.descuento.completo) + Math.round((bruto - juegos * suma) * pct / 10000) * 100;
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
    ' (domicilio $' + fila[10] + ')\nTransacción Wompi: ' + tx.id + ' · ' + (tx.payment_method_type || '');
  var para = [Session.getEffectiveUser().getEmail()].concat(CONFIG.AVISAR_A).filter(function (x, i, a) {
    return x && a.indexOf(x) === i; }).join(',');
  MailApp.sendEmail(para, 'Tobá: nuevo pago ' + estado + ' · ' + fila[3], cuerpo);
}

/** Prueba: crea un enlace de checkout con el primer producto (deja una fila PENDIENTE de prueba). */
function probar() {
  var t = tienda_();
  var r = doGet({ parameter: { items: t.kits[0].id + ':1', nombre: 'Prueba Tobá', tel: '3000000000',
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
