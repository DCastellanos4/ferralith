/**
 * businessProfileService.js - Ficha de negocio multi-tenant para modo recepcion marca blanca.
 *
 * Strict Policy: Zero Emojis.
 */
import { TENANT_PROPIETARIO, afirmarTenantId } from '../core/tenancy.js';

let storePorDefecto = null;

export function registrarStoreBusinessProfilePorDefecto(store) {
  storePorDefecto = store || null;
}

export function crearSqliteBusinessProfileStore(db) {
  const upsert = db.prepare(`
    INSERT INTO tenant_business_profiles (
      tenant_id, nombre_comercio, sector, ubicacion, horario_texto,
      hora_inicio_laboral, hora_fin_laboral, servicios_json,
      instrucciones_extra, notificar_dueno_reservas, actualizado_en
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id) DO UPDATE SET
      nombre_comercio = excluded.nombre_comercio,
      sector = excluded.sector,
      ubicacion = excluded.ubicacion,
      horario_texto = excluded.horario_texto,
      hora_inicio_laboral = excluded.hora_inicio_laboral,
      hora_fin_laboral = excluded.hora_fin_laboral,
      servicios_json = excluded.servicios_json,
      instrucciones_extra = excluded.instrucciones_extra,
      notificar_dueno_reservas = excluded.notificar_dueno_reservas,
      actualizado_en = excluded.actualizado_en
  `);
  const getByTenant = db.prepare('SELECT * FROM tenant_business_profiles WHERE tenant_id = ?');

  return {
    guardar(tenantId, perfil) {
      afirmarTenantId(tenantId);
      const ahora = new Date().toISOString();
      upsert.run(
        tenantId,
        String(perfil.nombreComercio || '').trim(),
        String(perfil.sector || '').trim(),
        String(perfil.ubicacion || '').trim(),
        String(perfil.horarioTexto || '').trim(),
        Number.isFinite(Number(perfil.horaInicioLaboral)) ? Number(perfil.horaInicioLaboral) : 9,
        Number.isFinite(Number(perfil.horaFinLaboral)) ? Number(perfil.horaFinLaboral) : 20,
        JSON.stringify(Array.isArray(perfil.servicios) ? perfil.servicios : []),
        String(perfil.instruccionesExtra || '').trim(),
        perfil.notificarDuenoReservas === false || perfil.notificarDuenoReservas === 0 ? 0 : 1,
        ahora
      );
      return this.obtener(tenantId);
    },
    obtener(tenantId) {
      afirmarTenantId(tenantId);
      const row = getByTenant.get(tenantId);
      if (!row) return null;
      let servicios = [];
      try {
        servicios = JSON.parse(row.servicios_json || '[]');
      } catch {
        servicios = [];
      }
      return {
        tenantId: row.tenant_id,
        nombreComercio: row.nombre_comercio || '',
        sector: row.sector || '',
        ubicacion: row.ubicacion || '',
        horarioTexto: row.horario_texto || '',
        horaInicioLaboral: Number(row.hora_inicio_laboral ?? 9),
        horaFinLaboral: Number(row.hora_fin_laboral ?? 20),
        servicios: Array.isArray(servicios) ? servicios : [],
        instruccionesExtra: row.instrucciones_extra || '',
        notificarDuenoReservas: row.notificar_dueno_reservas !== 0,
        actualizadoEn: row.actualizado_en
      };
    }
  };
}

function parsearServicioTexto(raw) {
  let texto = String(raw || '').trim();
  let duracionMin = 30;
  let precio = '';
  const mDur = texto.match(/(\d+)\s*(?:min(?:utos?)?|h(?:oras?)?)\b/i);
  if (mDur) {
    const val = Number(mDur[1]);
    duracionMin = /h/i.test(mDur[0]) ? val * 60 : val;
    texto = texto.replace(mDur[0], ' ');
  }
  const mPrecio = texto.match(/(\d+(?:[.,]\d+)?\s*(?:€|eur(?:os?)?))\b/i);
  if (mPrecio) {
    precio = mPrecio[1].trim();
    texto = texto.replace(mPrecio[0], ' ');
  }
  const nombre = texto.replace(/\s{2,}/g, ' ').replace(/^[\s\-:]+|[\s\-:]+$/g, '').trim() || String(raw || '').trim();
  return { nombre, duracionMin: duracionMin || 30, precio };
}

function normalizarServicios(servicios) {
  if (!servicios) return [];
  if (Array.isArray(servicios)) {
    return servicios
      .map((s) => {
        if (typeof s === 'string') return parsearServicioTexto(s);
        if (s && typeof s === 'object') {
          return {
            nombre: String(s.nombre || s.name || '').trim(),
            duracionMin: Number(s.duracionMin || s.duracion || 30) || 30,
            precio: String(s.precio || '').trim()
          };
        }
        return null;
      })
      .filter((s) => s && s.nombre);
  }
  return String(servicios)
    .split(/[;\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map(parsearServicioTexto);
}

export function parsearHorarioComercio(horarioTexto) {
  const norm = String(horarioTexto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  let diasLaborales = null;
  if (/\b(?:l\s*-\s*v|lunes\s+a\s+viernes)\b/.test(norm)) diasLaborales = [1, 2, 3, 4, 5];
  else if (/\b(?:l\s*-\s*s|lunes\s+a\s+sabado)\b/.test(norm)) diasLaborales = [1, 2, 3, 4, 5, 6];
  else if (/\b(?:l\s*-\s*d|todos\s+los\s+dias|lunes\s+a\s+domingo)\b/.test(norm)) diasLaborales = [0, 1, 2, 3, 4, 5, 6];
  else {
    const mapa = [
      [/\bdomingo\b/, 0], [/\blunes\b/, 1], [/\bmartes\b/, 2],
      [/\bmiercoles\b/, 3], [/\bjueves\b/, 4], [/\bviernes\b/, 5], [/\bsabado\b/, 6]
    ];
    const encontrados = mapa.filter(([re]) => re.test(norm)).map(([, d]) => d);
    if (encontrados.length > 0) diasLaborales = encontrados;
  }

  const tramos = [];
  const reTramo = /\b(\d{1,2})(?::(\d{2}))?\s*(?:a|-|–|hasta)\s*(\d{1,2})(?::(\d{2}))?\b/g;
  let m;
  while ((m = reTramo.exec(norm)) !== null) {
    const iniH = Number(m[1]), iniM = Number(m[2] || 0);
    const finH = Number(m[3]), finM = Number(m[4] || 0);
    if (iniH <= 23 && finH <= 23 && iniM < 60 && finM < 60) {
      const iniMin = iniH * 60 + iniM;
      const finMin = finH * 60 + finM;
      if (finMin > iniMin) tramos.push({ iniMin, finMin });
    }
  }
  return {
    diasLaborales,
    tramosHorarios: tramos,
    horaInicioLaboral: tramos.length > 0 ? Math.floor(Math.min(...tramos.map((t) => t.iniMin)) / 60) : null,
    horaFinLaboral: tramos.length > 0 ? Math.ceil(Math.max(...tramos.map((t) => t.finMin)) / 60) : null
  };
}

export function parsearOnboardingComercioTexto(texto, nombreActual = '') {
  const lineas = String(texto || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segmentos = [];
  for (const linea of lineas) {
    for (const parte of linea.split(/\.(?:\s+|$)/).map((s) => s.trim()).filter(Boolean)) {
      segmentos.push(parte);
    }
  }
  let ubicacion = '';
  let horarioTexto = '';
  const serviciosBrutos = [];

  for (const seg of segmentos) {
    const tienePrecioODur = /\b\d+(?:[.,]\d+)?\s*(?:€|eur(?:os?)?|min(?:utos?)?|h(?:oras?)?)\b/i.test(seg);
    const esHorario = /\b(?:abrimos|cerramos|horario|l\s*-\s*[vsd]|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/i.test(seg)
      || /\b\d{1,2}(?::\d{2})?\s*(?:a|-|–)\s*\d{1,2}(?::\d{2})?\b/.test(seg);
    const esUbicacion = /\b(?:calle|c\/|avda|avenida|plaza|paseo|camino|carretera|\d{5})\b/i.test(seg);

    if (esUbicacion && !tienePrecioODur && !ubicacion) {
      ubicacion = seg.replace(/^(?:direccion|ubicacion)\s*:?\s*/i, '').trim();
    } else if (esHorario && !tienePrecioODur) {
      horarioTexto = horarioTexto ? `${horarioTexto}, ${seg}` : seg.replace(/^horario\s*:?\s*/i, '').trim();
    } else if (tienePrecioODur) {
      serviciosBrutos.push(...seg.split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean));
    } else if (!esUbicacion && !esHorario && seg.includes(',')) {
      for (const trozo of seg.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!ubicacion && /\b(?:calle|c\/|avda|avenida|plaza|paseo|\d{5})\b/i.test(trozo)) ubicacion = trozo;
        else if (/\b(?:l\s*-\s*[vsd]|horario|\d{1,2}:\d{2})\b/i.test(trozo)) horarioTexto = horarioTexto ? `${horarioTexto}, ${trozo}` : trozo;
        else if (/\b\d+\s*(?:€|eur|min|h)\b/i.test(trozo)) serviciosBrutos.push(trozo);
      }
    }
  }

  const res = {};
  if (nombreActual) res.nombreComercial = nombreActual;
  if (ubicacion) res.ubicacion = ubicacion;
  if (horarioTexto) {
    res.horarioTexto = horarioTexto;
    const h = parsearHorarioComercio(horarioTexto);
    if (h.horaInicioLaboral !== null) res.horaInicioLaboral = h.horaInicioLaboral;
    if (h.horaFinLaboral !== null) res.horaFinLaboral = h.horaFinLaboral;
  }
  if (serviciosBrutos.length > 0) res.servicios = normalizarServicios(serviciosBrutos.join(', '));
  return res;
}

export function esFichaComercioCompleta(ficha) {
  return Boolean(
    ficha &&
    ficha.nombreComercio &&
    (ficha.ubicacion || ficha.horarioTexto) &&
    Array.isArray(ficha.servicios) &&
    ficha.servicios.length > 0
  );
}

export function guardarFichaComercio(tenantId = TENANT_PROPIETARIO, datos = {}, deps = {}) {
  const tid = tenantId || TENANT_PROPIETARIO;
  afirmarTenantId(tid);
  const store = deps.store || storePorDefecto;
  if (!store) {
    return { ok: false, error: 'Persistencia de fichas de comercio no disponible.' };
  }
  const previa = store.obtener(tid) || {};
  const perfil = {
    nombreComercio: datos.nombreComercio !== undefined ? datos.nombreComercio : (previa.nombreComercio || ''),
    sector: datos.sector !== undefined ? datos.sector : (previa.sector || ''),
    ubicacion: datos.ubicacion !== undefined ? datos.ubicacion : (previa.ubicacion || ''),
    horarioTexto: datos.horarioTexto !== undefined ? datos.horarioTexto : (previa.horarioTexto || ''),
    horaInicioLaboral: datos.horaInicioLaboral !== undefined ? Number(datos.horaInicioLaboral) : (previa.horaInicioLaboral ?? 9),
    horaFinLaboral: datos.horaFinLaboral !== undefined ? Number(datos.horaFinLaboral) : (previa.horaFinLaboral ?? 20),
    servicios: datos.servicios !== undefined ? normalizarServicios(datos.servicios) : (previa.servicios || []),
    instruccionesExtra: datos.instruccionesExtra !== undefined ? datos.instruccionesExtra : (previa.instruccionesExtra || ''),
    notificarDuenoReservas: datos.notificarDuenoReservas !== undefined ? Boolean(datos.notificarDuenoReservas) : (previa.notificarDuenoReservas ?? true)
  };
  if (!String(perfil.nombreComercio || '').trim()) {
    return { ok: false, error: 'Especifica al menos el nombre del comercio.' };
  }
  const guardada = store.guardar(tid, perfil);
  return { ok: true, ficha: guardada };
}

export function obtenerFichaComercio(tenantId = TENANT_PROPIETARIO, deps = {}) {
  const tid = tenantId || TENANT_PROPIETARIO;
  afirmarTenantId(tid);
  const store = deps.store || storePorDefecto;
  if (!store) return null;
  return store.obtener(tid);
}

export function formatearFichaParaPrompt(ficha) {
  if (!ficha || !ficha.nombreComercio) return '';
  const lineas = [`Comercio: ${ficha.nombreComercio}`];
  if (ficha.sector) lineas.push(`Sector: ${ficha.sector}`);
  if (ficha.ubicacion) lineas.push(`Ubicacion: ${ficha.ubicacion}`);
  if (ficha.horarioTexto) {
    lineas.push(`Horario: ${ficha.horarioTexto}`);
  } else {
    lineas.push(`Horario laboral: ${String(ficha.horaInicioLaboral ?? 9).padStart(2, '0')}:00 a ${String(ficha.horaFinLaboral ?? 20).padStart(2, '0')}:00`);
  }
  if (Array.isArray(ficha.servicios) && ficha.servicios.length > 0) {
    const lista = ficha.servicios.map((s) => {
      const partes = [s.nombre];
      if (s.duracionMin) partes.push(`${s.duracionMin} min`);
      if (s.precio) partes.push(s.precio);
      return partes.join(' - ');
    });
    lineas.push(`Servicios: ${lista.join(' | ')}`);
  }
  if (ficha.instruccionesExtra) {
    lineas.push(`Reglas del comercio: ${ficha.instruccionesExtra}`);
  }
  return lineas.join('\n');
}
