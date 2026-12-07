/**
 * whatsappSessionManager.js - Gestor multi-sesion de WhatsApp (Baileys) por comercio.
 *
 * Permite que cada tenant conecte su propio numero de WhatsApp con credenciales
 * aisladas, enrutando al dueno como 'usuario' y a clientes externos como 'cliente_final',
 * con pausa automatica (Human Takeover) cuando el dueno responde manualmente.
 *
 * Strict Policy: Zero Emojis.
 */
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import makeWASocket, { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import QRErrorCorrectLevel from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';
import { DATA_DIR } from '../../../config/paths.js';
import { afirmarTenantId, TENANT_PROPIETARIO } from '../../../core/tenancy.js';
import { consultarFerralithEnAmbito } from '../../../core/ferralithAgent.js';
import { obtenerFichaComercio } from '../../../services/businessProfileService.js';
import { obtenerHistorial, registrarIntercambio } from '../../../services/conversationHistoryService.js';

const PAUSA_HUMANA_MS = 2 * 60 * 60 * 1000;
const sesiones = new Map();
const pausasHumanas = new Map();
const mensajesEnviadosBot = new Set();

function registrarIdEnviadoBot(id) {
  if (!id) return;
  mensajesEnviadosBot.add(id);
  if (mensajesEnviadosBot.size > 500) {
    const first = mensajesEnviadosBot.values().next().value;
    if (first) mensajesEnviadosBot.delete(first);
  }
}

export function resetSesionesComercio() {
  sesiones.clear();
  pausasHumanas.clear();
  mensajesEnviadosBot.clear();
}

export function obtenerSesionComercio(tenantId) {
  afirmarTenantId(tenantId);
  return sesiones.get(tenantId) || null;
}

export function listarSesionesComercioActivas() {
  return Array.from(sesiones.entries())
    .filter(([, info]) => info?.estado === 'conectado' && info?.sock)
    .map(([tenantId, info]) => ({ tenantId, sock: info.sock, info }));
}

export function marcarPausaHumana(tenantId, remoteJid, duracionMs = PAUSA_HUMANA_MS, ahoraMs = Date.now()) {
  const clave = `${tenantId}::${remoteJid}`;
  pausasHumanas.set(clave, ahoraMs + duracionMs);
}

export function estaPausadoPorHumano(tenantId, remoteJid, ahoraMs = Date.now()) {
  const clave = `${tenantId}::${remoteJid}`;
  const hasta = pausasHumanas.get(clave);
  if (!hasta) return false;
  if (ahoraMs >= hasta) {
    pausasHumanas.delete(clave);
    return false;
  }
  return true;
}

function extraerTextoPlano(msg) {
  const m = msg?.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

export async function procesarMensajeSesionComercio({ tenantId, sock, msg, deps = {} } = {}) {
  afirmarTenantId(tenantId);
  if (tenantId === TENANT_PROPIETARIO) return { accion: 'ignorado_propietario' };
  const remoteJid = msg?.key?.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@g.us')) {
    return { accion: 'ignorado_jid' };
  }

  if (msg?.key?.fromMe) {
    if (msg?.key?.id && mensajesEnviadosBot.has(msg.key.id)) {
      mensajesEnviadosBot.delete(msg.key.id);
      return { accion: 'ignorado_eco_bot' };
    }
    const textoHumano = extraerTextoPlano(msg);
    if (/^\/(reanudar|bot)\b/i.test(textoHumano)) {
      pausasHumanas.delete(`${tenantId}::${remoteJid}`);
      return { accion: 'pausa_humana_reanudada' };
    }
    marcarPausaHumana(tenantId, remoteJid, deps.pausaHumanaMs ?? PAUSA_HUMANA_MS, deps.ahoraMs);
    return { accion: 'pausa_humana' };
  }

  if (!msg?.message) return { accion: 'ignorado_vacio' };

  const texto = extraerTextoPlano(msg);
  if (!texto) return { accion: 'ignorado_sin_texto' };

  if (estaPausadoPorHumano(tenantId, remoteJid, deps.ahoraMs)) {
    if (/^\/(reanudar|bot)\b/i.test(texto)) {
      pausasHumanas.delete(`${tenantId}::${remoteJid}`);
    } else {
      return { accion: 'ignorado_pausa_humana' };
    }
  }

  const remitenteLimpio = remoteJid.split('@')[0].replace(/\D/g, '');
  const tenantRepo = deps.tenantRepository;
  let esDueno = false;
  if (tenantRepo && typeof tenantRepo.buscar === 'function') {
    const tMatch = tenantRepo.buscar('whatsapp', remoteJid) || tenantRepo.buscar('whatsapp', `${remitenteLimpio}@s.whatsapp.net`) || tenantRepo.buscar('whatsapp', remitenteLimpio);
    esDueno = tMatch === tenantId;
  }

  const rol = esDueno ? 'usuario' : 'cliente_final';
  const procesador = deps.procesarMensaje || consultarFerralithEnAmbito;

  const ficha = obtenerFichaComercio(tenantId, { store: deps.businessProfileStore });
  const jidDuenoRaw = tenantRepo?.buscarIdentidadPorTenant?.(tenantId, 'whatsapp') || null;
  const jidDueno = jidDuenoRaw ? (jidDuenoRaw.includes('@') ? jidDuenoRaw : `${jidDuenoRaw}@s.whatsapp.net`) : null;

  const historialReciente = deps.omitirHistorial ? [] : obtenerHistorial(remoteJid, { tenantId }).slice(-10);

  const respuesta = await procesador(texto, historialReciente, {
    tenantId,
    chatId: remoteJid,
    controlUso: deps.controlUso || { autorizar: () => ({ permitido: true }), medir: () => ({ ok: true }), confirmarMedicion: () => true },
    rolDeTenant: () => rol,
    permisosDeTenant: (id) => (tenantRepo && typeof tenantRepo.leerPermisos === 'function' ? tenantRepo.leerPermisos(id) : []),
    oauthTokenStore: deps.oauthTokenStore,
    businessProfileStore: deps.businessProfileStore,
    oauthEncryptionKey: deps.oauthEncryptionKey,
    googleClientId: deps.googleClientId,
    publicUrlOAuth: deps.publicUrlOAuth,
    googleCalendarToken: deps.googleCalendarToken,
    fetchFnCalendar: deps.fetchFnCalendar,
    chatCompletion: deps.chatCompletion,
    clienteFinalTelefono: remitenteLimpio,
    notificarDuenoCita: (rol === 'cliente_final' && jidDueno && ficha?.notificarDuenoReservas !== false)
      ? async (evento) => {
          const aviso = `Nueva cita agendada por WhatsApp:\n- Cliente: +${remitenteLimpio}\n- Titulo: ${evento.titulo}\n- Inicio: ${evento.inicio}`;
          await sock.sendMessage(jidDueno, { text: aviso }).catch(() => {});
        }
      : undefined
  });

  if (respuesta && !deps.omitirHistorial) {
    try {
      registrarIntercambio(remoteJid, texto, String(respuesta), { tenantId });
    } catch {}
  }

  if (respuesta && typeof sock?.sendMessage === 'function') {
    const enviado = await sock.sendMessage(remoteJid, { text: String(respuesta) }, { quoted: msg });
    registrarIdEnviadoBot(enviado?.key?.id);
  }

  return { accion: 'respondido', rol, respuesta };
}

export async function iniciarSesionComercio(tenantId, deps = {}) {
  afirmarTenantId(tenantId);
  if (tenantId === TENANT_PROPIETARIO) throw new Error('El propietario usa la sesion principal.');
  const existente = sesiones.get(tenantId);
  if (existente && !deps._forzarReconexion && ['conectado', 'iniciando', 'esperando_qr'].includes(existente.estado)) {
    return { ok: true, tenantId, estado: existente.estado, qr: existente.qr || null };
  }

  const baseDir = deps.dataDir || DATA_DIR;
  const authDir = path.join(path.resolve(baseDir), 'tenants', tenantId, 'wa_auth');
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state
  });

  const veniaDeQrPrevio = Boolean(existente?.pendienteBienvenidaQr);
  const info = { sock, estado: 'iniciando', qr: null, pendienteBienvenidaQr: veniaDeQrPrevio, actualizadoEn: new Date().toISOString() };
  sesiones.set(tenantId, info);

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      info.qr = qr;
      info.estado = 'esperando_qr';
      info.pendienteBienvenidaQr = true;
      info.actualizadoEn = new Date().toISOString();
    }
    if (connection === 'open') {
      const veniaDeQr = info.pendienteBienvenidaQr;
      info.pendienteBienvenidaQr = false;
      info.qr = null;
      info.estado = 'conectado';
      info.actualizadoEn = new Date().toISOString();
      if (veniaDeQr) {
        const jidDuenoRaw = deps.tenantRepository?.buscarIdentidadPorTenant?.(tenantId, 'whatsapp') || null;
        const jidDueno = jidDuenoRaw ? (jidDuenoRaw.includes('@') ? jidDuenoRaw : `${jidDuenoRaw}@s.whatsapp.net`) : null;
        if (jidDueno) {
          sock.sendMessage(jidDueno, { text: 'WhatsApp del negocio conectado correctamente. Ya estoy atendiendo tus citas por aqui.' })
            .then((env) => registrarIdEnviadoBot(env?.key?.id))
            .catch(() => {});
        }
      }
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      info.estado = code === DisconnectReason.loggedOut ? 'desconectado' : 'reconectando';
      info.actualizadoEn = new Date().toISOString();
      if (code !== DisconnectReason.loggedOut) {
        const delayMs = code === DisconnectReason.restartRequired ? 500 : 2000;
        setTimeout(() => { iniciarSesionComercio(tenantId, { ...deps, _forzarReconexion: true }).catch(() => {}); }, delayMs);
      } else {
        sesiones.delete(tenantId);
        try { fs.rmSync(authDir, { recursive: true, force: true }); } catch {}
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    for (const msg of messages) {
      try {
        await procesarMensajeSesionComercio({ tenantId, sock, msg, deps });
      } catch (err) {
        console.error(`[WhatsApp Comercio ${tenantId}] Error procesando mensaje:`, err.message);
      }
    }
  });

  return { ok: true, tenantId, estado: info.estado, qr: info.qr };
}

export function obtenerEstadoSesionComercio(tenantId) {
  afirmarTenantId(tenantId);
  const info = sesiones.get(tenantId);
  if (!info) return { ok: true, tenantId, estado: 'inactiva', qr: null };
  return { ok: true, tenantId, estado: info.estado, qr: info.qr || null };
}

export async function iniciarSesionesComerciosExistentes(deps = {}) {
  const baseDir = path.resolve(deps.dataDir || DATA_DIR);
  const tenantsDir = path.join(baseDir, 'tenants');
  if (!fs.existsSync(tenantsDir)) return [];
  const iniciados = [];
  for (const entry of fs.readdirSync(tenantsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tenantId = entry.name;
    const credsPath = path.join(tenantsDir, tenantId, 'wa_auth', 'creds.json');
    if (!fs.existsSync(credsPath)) continue;
    const t = deps.tenantRepository?.obtener?.(tenantId);
    if (t && t.estado && t.estado !== 'activo') continue;
    try {
      await iniciarSesionComercio(tenantId, deps);
      iniciados.push(tenantId);
    } catch {}
  }
  return iniciados;
}

export async function cerrarSesionComercio(tenantId) {
  afirmarTenantId(tenantId);
  const info = sesiones.get(tenantId);
  if (!info) return { ok: false, error: 'Sesion no activa.' };
  try {
    await info.sock?.logout?.();
  } catch { /* ignorar error de logout */ }
  sesiones.delete(tenantId);
  return { ok: true, tenantId };
}

export function generarSvgQr(texto, tamanoPx = 280) {
  if (!texto) return '';
  const qr = new QRCode(-1, QRErrorCorrectLevel.M);
  qr.addData(String(texto));
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const total = count + margin * 2;
  const rects = [];
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        rects.push(`<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${tamanoPx}" height="${tamanoPx}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#000000">${rects.join('')}</g></svg>`;
}

export function renderizarPaginaQrComercio(tenantId, info = {}) {
  const tidSeguro = String(tenantId || '').replace(/[<>&"]/g, '');
  const estado = info?.estado || 'inactiva';
  const conectado = estado === 'conectado';
  const svg = (!conectado && info?.qr) ? generarSvgQr(info.qr, 280) : '';
  const cuerpo = conectado
    ? '<p style="color:#059669;font-weight:600;">WhatsApp conectado correctamente. Ya puedes cerrar esta ventana.</p>'
    : (svg
      ? `<p>Escanea este codigo QR desde WhatsApp en tu movil (Ajustes &gt; Dispositivos vinculados &gt; Vincular dispositivo):</p><div style="margin:20px auto;display:inline-block;padding:12px;background:#fff;border:1px solid #cbd5e1;border-radius:12px;">${svg}</div>`
      : `<p>Estado actual: <strong>${estado}</strong>. Esperando codigo QR (se actualiza automaticamente cada 5 segundos)...</p>`);
  const refreshSeg = svg ? 20 : 3;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${conectado ? '' : `<meta http-equiv="refresh" content="${refreshSeg}">`}<title>Vincular WhatsApp - ${tidSeguro}</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:36px 16px;background:#f8fafc;color:#0f172a;"><h2>Vincular WhatsApp (${tidSeguro})</h2>${cuerpo}</body></html>`;
}
