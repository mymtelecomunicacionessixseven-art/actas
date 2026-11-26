/* Lector de la captura de Scord "Asignación de Materiales a Técnicos de Contratas".
   Lo usan la página de actas y la página de consumo (../actas/lector-captura.js).
   Lee la imagen con OCR en el navegador (Tesseract.js, se descarga de jsdelivr la primera vez)
   y devuelve { orden, fecha, tecnico, almacen, filial, mov, labor, items: [...] }.
   Cada ítem: { codigo, descripcion, um, stock, precio, cant, series, dudosa }.
   Se comprueba STOCK − ASIGNADOS = SALDO en cada fila; si no cuadra, o si el código se corrigió,
   el ítem trae en "dudosa" el motivo para revisarlo con la captura. */
(function () {
  const normal = s => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

  // Número escrito en Perú o leído de la captura: "20000.00", "1,000.50", "4".
  function numero(s) {
    let t = String(s ?? '').replace(/[^\d.,-]/g, '');
    if (!/\d/.test(t)) return null;
    if (t.includes(',') && t.includes('.')) t = t.replace(/,/g, '');
    else if (t.includes(',')) t = /,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
    const n = parseFloat(t); return isFinite(n) ? n : null;
  }

  const cargarImagen = src => new Promise((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => mal(new Error('no se pudo abrir la imagen')); i.src = src; });
  // Copia liviana (JPEG) para guardar en el acta.
  function reducir(img, ancho = 1400, calidad = 0.75) {
    const f = Math.min(1, ancho / img.naturalWidth), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * f); c.height = Math.round(img.naturalHeight * f);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', calidad);
  }

  let tesseract = null;
  function cargarTesseract() {
    return tesseract ??= new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
      s.onload = () => ok(window.Tesseract);
      s.onerror = () => { tesseract = null; mal(new Error('no se pudo cargar el lector de texto (¿sin internet?)')); };
      document.head.appendChild(s);
    });
  }

  // catalogo: { CODIGO: { desc, um } } con los materiales conocidos (sirve para corregir códigos y descripciones).
  async function leer(img, { catalogo = {}, progreso = () => {} } = {}) {
    progreso('Cargando el lector de texto…');
    const T = await cargarTesseract();
    // Se amplía y pasa a grises: el texto de la tabla es pequeño.
    const f = Math.max(1, Math.min(3, 2600 / img.naturalWidth)), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * f); c.height = Math.round(img.naturalHeight * f);
    const x = c.getContext('2d'); x.filter = 'grayscale(1) contrast(1.25)'; x.drawImage(img, 0, 0, c.width, c.height);
    const w = await T.createWorker('spa', 1, { logger: m => { if (m.status === 'recognizing text') progreso(`Leyendo la captura… ${Math.round(m.progress * 100)} %`); } });
    let texto = '';
    try { await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' }); texto = (await w.recognize(c)).data.text; }
    finally { await w.terminate(); }
    return interpretar(texto, catalogo);
  }

  // Unidades de medida que puede traer la columna UM.
  const UMS = new Set(['UNIDAD', 'UNIDADES', 'UND', 'UNID', 'UN', 'METROS', 'METRO', 'MTS', 'MT', 'M', 'ROLLO', 'ROLLOS', 'CAJA', 'CAJAS', 'PAQUETE', 'PAQ', 'KIT', 'PAR', 'PARES', 'BOLSA', 'KG', 'KILO', 'LITRO', 'LT', 'JUEGO', 'GALON', 'PIEZA', 'PZA', 'CIENTO', 'MILLAR', 'CONO', 'BOBINA']);

  function interpretar(texto, catalogo = {}) {
    const r = { items: [] };
    const lineas = texto.split(/\r?\n/).map(l => l.replace(/[|\[\]{}“”"‘’`]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const l of lineas) {
      const L = l.toUpperCase(), N = normal(l).toUpperCase();
      let m;
      if ((m = N.match(/NRO\.?\s*(?:DE\s*)?ORDEN\W*(\d+)/))) r.orden = m[1];
      if ((m = N.match(/FILIAL\W+([A-Z ]+?)\s*$/))) r.filial = m[1].trim();
      if ((m = L.match(/^\W*ALMAC[EÉ]N\W+(.+)$/))) r.almacen = m[1].trim();
      if ((m = N.match(/FECHA\W*(\d{1,2})\s*\/\s*(\d{1,2})\s*\/\s*(\d{4})/))) r.fecha = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
      if ((m = N.match(/TIPO\s*(?:DE\s*)?MOVIMIENTO\W+(.+)$/))) r.mov = m[1].trim();
      if ((m = L.match(/^\W*T[EÉ]CNICO\W+(.+?)(?:\s+C[OÓ]DIGO\s*(?:DE\s*)?LABOR\b.*)?$/))) r.tecnico = m[1].replace(/\s*,\s*/g, ', ').trim();
      if ((m = N.match(/CODIGO\s*(?:DE\s*)?LABOR\W*([A-Z0-9-]+)?\s*$/)) && m[1]) r.labor = m[1];
      const it = fila(L); if (it) r.items.push(it);
    }
    corregirCodigos(r.items, catalogo);
    return r;
  }

  // Una fila: CÓDIGO  DESCRIPCIÓN  UM  STOCK  PRECIO  ASIGNADOS  (íconos)  SALDO.
  function fila(L) {
    // Código al inicio (MAT001, EQI001), tal como se leyó: corregirCodigos() arregla después O/0, I/1, etc.
    const m = L.match(/^\W*([A-Z0-9]{4,14})\s+(.*)$/);
    if (!m || !/\d/.test(m[1])) return null;   // "CODIGO DSCMATERIAL...", "ALMACEN ..." u otras palabras
    const tk = m[2].split(' ');
    let iUm = -1;
    for (let i = tk.length - 1; i >= 0; i--) if (UMS.has(normal(tk[i]).toUpperCase().replace(/[^A-Z]/g, ''))) { iUm = i; break; }
    const iNum = iUm >= 0 ? iUm + 1 : tk.findIndex(t => /^\d[\d.,]*$/.test(t));
    if (iNum < 0) return null;
    const descripcion = tk.slice(0, iUm >= 0 ? iUm : iNum).join(' ').trim();
    const um = iUm >= 0 ? normal(tk[iUm]).toUpperCase().replace(/[^A-Z]/g, '') : '';
    // Números al final de la fila (los íconos de la columna sin título se descartan).
    const nums = tk.slice(iNum).map(t => t.match(/\d[\d.,]*/)).filter(Boolean).map(x => numero(x[0])).filter(n => n != null);
    const it = { codigo: m[1], descripcion, um, stock: '', precio: '', cant: 0, series: '', dudosa: '' };
    const r3 = n => Math.round(n * 1000) / 1000;
    if (nums.length >= 4) {
      const [st, pr] = nums, as = nums[nums.length - 2], sa = nums[nums.length - 1];
      Object.assign(it, { stock: st, precio: pr, cant: as });
      if (Math.abs(st - as - sa) >= 0.011) {
        if (st - sa > 0) Object.assign(it, { cant: r3(st - sa), dudosa: `Se leyó ${as} asignados pero stock − saldo = ${r3(st - sa)}; se usó ${r3(st - sa)}. Revísalo con la captura.` });
        else it.dudosa = 'Stock, asignados y saldo no cuadran: revísalo con la captura.';
      }
    } else if (nums.length === 3) {
      const [st, pr, sa] = nums;
      Object.assign(it, { stock: st, precio: pr, cant: Math.max(0, r3(st - sa)), dudosa: 'No se leyó la columna Asignados: se calculó como stock − saldo. Revísalo.' });
    } else it.dudosa = 'No se leyeron bien los números de esta fila: complétalos con la captura.';
    return it;
  }

  /* El OCR confunde letras y números en el código (MAT004 → "MATO004", EQI001 → "EQ1001").
     Se toma la forma más común de la captura (p. ej. 3 letras + 3 dígitos) y se ajusta cada código a ella;
     si el código existe en el catálogo, se usan su descripción y unidad. */
  const esqueleto = s => s.replace(/[OQD]/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
  function corregirCodigos(items, cat) {
    const formas = {};
    for (const it of items) { const x = it.codigo.match(/^([A-Z]+)(\d+)$/); if (x) { const k = x[1].length + ',' + x[2].length; formas[k] = (formas[k] || 0) + 1; } }
    const [nl, nd] = (Object.entries(formas).sort((a, b) => b[1] - a[1])[0]?.[0] || '0,0').split(',').map(Number);
    const aLetra = { 0: 'O', 1: 'I', 5: 'S', 8: 'B', 2: 'Z', 6: 'G' }, aDigito = { O: '0', Q: '0', D: '0', I: '1', L: '1', S: '5', B: '8', Z: '2', G: '6' };
    for (const it of items) {
      const crudo = it.codigo; let c = crudo;
      if (!cat[c] && nl) {
        const le = [...c.slice(0, nl)].map(ch => aLetra[ch] || ch).join('');
        let di = [...c.slice(nl)].map(ch => aDigito[ch] || ch).join('');
        while (nd && di.length > nd && di[0] === '0') di = di.slice(1);
        if (/^[A-Z]+$/.test(le) && /^\d+$/.test(di)) c = le + di;
      }
      if (!cat[c]) { const k = Object.keys(cat).find(k => esqueleto(k) === esqueleto(c)); if (k) c = k; }
      it.codigo = c;
      const x = cat[c];
      if (c !== crudo && !x) it.dudosa ||= `El código se leyó "${crudo}" y se corrigió a "${c}": confírmalo con la captura.`;
      if (x?.desc) it.descripcion = String(x.desc).toUpperCase();
      if (!it.um && x?.um) it.um = x.um;
    }
    return items;
  }

  window.LectorCaptura = { leer, interpretar, numero, reducir, cargarImagen };
})();
