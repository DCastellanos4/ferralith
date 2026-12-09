import http from 'http';
import crypto from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './src/config/config.js';
import { DATA_DIR } from './src/config/paths.js';
import { programarMensaje } from './src/services/scheduledMessageService.js';
import { resolvePromoVideoPath, PROMO_VIDEO_CAPTION } from './src/services/outreachReplyService.js';
// Canal HTTP sobre el hexagono: mismo puerto de entrada que WhatsApp y CLI.
import { procesarMensajeEntrante, contenedorCompartido } from './src/composition/container.js';
import { crearInboundMessage } from './src/ports/inbound/InboundMessage.js';
import { esTenantIdValido } from './src/core/tenancy.js';
import { provisionarTenant } from './src/services/tenantProvisioningService.js';
import { esNombrePlanValido, PLANES } from './src/services/tenantQuotaService.js';
import {
  listarRecordatorios,
  crearRecordatorio,
  cancelarRecordatorio
} from './src/services/reminderService.js';
import { generarBriefingCompleto } from './src/services/dailyBriefing.js';
import {
  consultarSaludServidor,
  iniciarVigilanteProactivo
} from './src/monitors/proactiveAlerts.js';
import { generarResumenInteligente } from './src/services/summarizerService.js';
import {
  listarMemorias,
  guardarMemoria,
  buscarMemorias,
  olvidarMemoria
} from './src/services/memoryService.js';
import {
  listarProductosVigilados,
  vigilarProducto,
  cancelarVigilancia,
  iniciarSniperWatchdog
} from './src/monitors/sniperService.js';
import { consultarClima } from './src/services/weatherService.js';
import {
  verifySignature,
  handleWebhookPayload
} from './src/monitors/githubWebhookService.js';
import { iniciarObservabilidad, atenderMetricas } from './src/observability/telemetry.js';
import { generarEnlaceGoogleOAuth, procesarCallbackGoogleOAuth, firmarEnlacePublico, generarUrlsOnboardingTenant } from './src/services/tenantOAuthService.js';
import { enqueueAlert } from './src/services/alertQueueService.js';
import { iniciarSesionComercio, obtenerEstadoSesionComercio, cerrarSesionComercio, renderizarPaginaQrComercio, generarSvgQr } from './src/adapters/inbound/whatsapp/whatsappSessionManager.js';

// Observabilidad (Mejora 3): OTel + Prometheus, apagada salvo
// DAVIS_OTEL_ENABLED=true. No-op seguro si las deps faltan.
iniciarObservabilidad({ servicio: 'jarvis-api', puertoMetricas: Number(process.env.DAVIS_METRICS_PUERTO_API || 9465) })
  .catch((e) => console.error('[Observabilidad] init fallido:', e.message));

const PUERTO = config.port;
// API is local by default. Remote access requires a separately authorized proxy,
// never a public listener selected while repairing a missing bearer token.
export function resolverHostApi(host=process.env.DAVIS_API_HOST||'127.0.0.1'){
  if(!['127.0.0.1','::1','localhost'].includes(host))throw new TypeError('API_LOOPBACK_HOST_REQUIRED');
  return host;
}

if (process.env.STANDALONE_API === 'true') {
  iniciarVigilanteProactivo();
  iniciarSniperWatchdog();
}

const MAX_BODY_BYTES = 1024 * 1024;
const OAUTH_RL_VENTANA_MS = 60 * 1000;
const OAUTH_RL_MAX = 30;
const oauthRateLimitMap = new Map();

function permitirOAuthPorIp(req) {
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const ahora = Date.now();
  const prev = (oauthRateLimitMap.get(ip) || []).filter((ts) => (ahora - ts) < OAUTH_RL_VENTANA_MS);
  if (prev.length >= OAUTH_RL_MAX) {
    oauthRateLimitMap.set(ip, prev);
    return false;
  }
  prev.push(ahora);
  oauthRateLimitMap.set(ip, prev);
  if (oauthRateLimitMap.size > 500) {
    const first = oauthRateLimitMap.keys().next().value;
    if (first !== undefined) oauthRateLimitMap.delete(first);
  }
  return true;
}

async function consultarControlWhatsapp(ruta, method = 'GET') {
  const port = Number(process.env.WA_TENANT_CONTROL_PORT || 3002);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}${ruta}`, {
      method,
      signal: AbortSignal.timeout(2500)
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

function renderizarPaginaEstadoOAuth(titulo, mensaje, esOk = true) {
  const t = String(titulo || '').replace(/[<>&"]/g, '');
  const m = String(mensaje || '').replace(/[<>&"]/g, '');
  const btn = esOk ? '<a class="btn" href="https://wa.me/34711222006">Volver a Ferralith en WhatsApp</a>' : '';
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ferralith - ${t}</title><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1D1A17;color:#E8E0D0;font-family:system-ui,-apple-system,sans-serif;padding:24px}
.card{max-width:440px;width:100%;background:#34302B;border:1px solid rgba(232,224,208,.14);border-left:4px solid #CF7A45;border-radius:12px;padding:28px 24px;text-align:center}
.logo{width:44px;height:44px;margin-bottom:10px}
.tag{font:600 12px/1 ui-monospace,monospace;letter-spacing:.1em;color:#CF7A45;text-transform:uppercase;margin-bottom:14px}
h2{margin:0 0 12px;font-size:22px;color:#E8E0D0}
p{color:#A59C8E;font-size:15px;line-height:1.5;margin:0 0 18px}
.btn{display:inline-block;padding:11px 18px;background:#CF7A45;color:#1D1A17;font-weight:700;text-decoration:none;border-radius:8px}
</style></head><body><div class="card"><svg class="logo" viewBox="0 0 96 96" aria-hidden="true"><polygon points="48,6 86,28 86,36 10,60 10,28" fill="#E8E0D0"/><polygon points="10,66 86,42 86,68 48,90 10,68" fill="#E8E0D0"/><polygon points="10,60 86,36 86,42 10,66" fill="#CF7A45"/></svg><div class="tag">Ferralith</div><h2>${t}</h2><p>${m}</p>${btn}</div></body></html>`;
}

function compararTokenSeguro(recibido, esperado) {
  if (typeof recibido !== 'string' || typeof esperado !== 'string' || !esperado) return false;
  const bufA = Buffer.from(recibido, 'utf8');
  const bufB = Buffer.from(esperado, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parsearBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.on('data', chunk => {
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

export async function handleApiRequest(req, res) {
  const corsOrigin = process.env.DAVIS_CORS_ORIGIN || '';
  if (corsOrigin) {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Token, X-Hub-Signature-256');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'URL o cabecera Host invalida.' }));
    return;
  }

  // Metricas Prometheus: SOLO localhost (Prometheus convive en el VPS).
  if (req.method === 'GET' && url.pathname === '/metrics') {
    if (await atenderMetricas(req, res)) return;
  }

  if (req.method === 'GET' && url.pathname === '/whatsapp/qr') {
    const tidQr = url.searchParams.get('tenantId') || '';
    const sigQr = url.searchParams.get('sig') || '';
    const qrSecret = process.env.OAUTH_STATE_SECRET || process.env.MEMORY_ENCRYPTION_KEY || process.env.API_TOKEN || config.apiToken || '';
    const sigEsperada = qrSecret && esTenantIdValido(tidQr) && tidQr !== 'propietario'
      ? crypto.createHmac('sha256', qrSecret).update(`qr:${tidQr}`).digest('hex').slice(0, 24)
      : '';
    if (!sigEsperada || !compararTokenSeguro(sigQr, sigEsperada)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Enlace QR no valido o caducado.');
      return;
    }
    let estadoInfo = await consultarControlWhatsapp(`/internal/whatsapp/qr?tenantId=${encodeURIComponent(tidQr)}`);
    if (!estadoInfo) {
      estadoInfo = obtenerEstadoSesionComercio(tidQr);
      if (estadoInfo.estado === 'inactiva' || estadoInfo.estado === 'desconectado') {
        try {
          estadoInfo = await iniciarSesionComercio(tidQr, {
            tenantRepository: contenedorCompartido.persistencia?.tenantRepository,
            controlUso: contenedorCompartido.quotaService,
            oauthTokenStore: contenedorCompartido.persistencia?.oauthTokenStore,
            businessProfileStore: contenedorCompartido.persistencia?.businessProfileStore,
            oauthEncryptionKey: process.env.OAUTH_ENCRYPTION_KEY || process.env.MEMORY_ENCRYPTION_KEY || '',
            googleClientId: process.env.GOOGLE_CLIENT_ID || '',
            publicUrlOAuth: process.env.DAVIS_PUBLIC_URL || ''
          });
        } catch {}
      }
    }
    if (url.searchParams.get('format') === 'json') {
      const conectado = estadoInfo?.estado === 'conectado';
      const qrSvg = (!conectado && estadoInfo?.qr) ? generarSvgQr(estadoInfo.qr, 260) : '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, estado: estadoInfo?.estado || 'inactiva', qr: estadoInfo?.qr || null, qrSvg }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderizarPaginaQrComercio(tidQr, estadoInfo, sigQr));
    return;
  }

  // OAuth2 Multi-Tenant 1-clic: inicio y callback de Google (Calendar / Gmail)
  if (req.method === 'GET' && (url.pathname === '/oauth/google/start' || url.pathname === '/oauth/google/callback')) {
    if (!permitirOAuthPorIp(req)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Demasiadas peticiones OAuth. Intentalo en un minuto.' }));
      return;
    }
  }
  if (req.method === 'GET' && url.pathname === '/oauth/google/start') {
    const tenantId = url.searchParams.get('tenantId') || 'propietario';
    const servicio = url.searchParams.get('servicio') || 'calendar';
    if (!esTenantIdValido(tenantId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'tenantId invalido.' }));
      return;
    }
    if (tenantId !== 'propietario') {
      const sigOAuth = url.searchParams.get('sig') || '';
      const sigEsperada = firmarEnlacePublico('oauth', tenantId);
      if (!sigEsperada || !compararTokenSeguro(sigOAuth, sigEsperada)) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderizarPaginaEstadoOAuth('Enlace no valido', 'El enlace de autorizacion ha caducado o no es valido. Solicita uno nuevo en WhatsApp.', false));
        return;
      }
    }
    const baseUrl = process.env.DAVIS_PUBLIC_URL || `http://${req.headers.host || '127.0.0.1:' + PUERTO}`;
    const enlace = generarEnlaceGoogleOAuth({ tenantId, servicio, baseUrl });
    if (!enlace.ok) {
      res.writeHead(enlace.configRequired ? 503 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: enlace.error }));
      return;
    }
    if (url.searchParams.get('format') === 'json' || (req.headers.accept || '').includes('application/json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: enlace.url, servicio: enlace.servicio, tenantId: enlace.tenantId }));
      return;
    }
    res.writeHead(302, { Location: enlace.url });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/oauth/google/callback') {
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const errParam = url.searchParams.get('error');
    if (errParam) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderizarPaginaEstadoOAuth('Conexion cancelada', 'No se concedieron permisos de Google. Puedes cerrar esta ventana.', false));
      return;
    }
    const baseUrl = process.env.DAVIS_PUBLIC_URL || `http://${req.headers.host || '127.0.0.1:' + PUERTO}`;
    const resultado = await procesarCallbackGoogleOAuth({ code, state, baseUrl });
    if (!resultado.ok) {
      res.writeHead(resultado.configRequired ? 503 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderizarPaginaEstadoOAuth('Error al conectar Google', String(resultado.error || 'Error desconocido'), false));
      return;
    }
    try {
      const servs = (resultado.servicios || []).join(', ');
      if (!resultado.tenantId || resultado.tenantId === 'propietario') {
        enqueueAlert({
          title: 'Google conectado',
          details: `Servicios activados (${servs}) para tu cuenta. Ya puedes usar Google Calendar desde WhatsApp.`,
          priority: 'high'
        });
      } else {
        const waId = contenedorCompartido?.tenantRepository?.buscarIdentidadPorTenant?.(resultado.tenantId, 'whatsapp');
        if (waId) {
          const destinatarioJid = waId.includes('@') ? waId : `${waId}@s.whatsapp.net`;
          const credsWa = path.join(path.resolve(DATA_DIR), 'tenants', resultado.tenantId, 'wa_auth', 'creds.json');
          const { qrUrl } = generarUrlsOnboardingTenant({ tenantId: resultado.tenantId, baseUrl });
          const paso3 = (!fs.existsSync(credsWa) && qrUrl)
            ? `\n\nPaso 3/3 - Vincula ahora el WhatsApp de tu negocio abriendo este enlace desde el ordenador y escaneando el QR:\n${qrUrl}`
            : '';
          enqueueAlert({
            title: 'Google Calendar conectado',
            details: `Servicios activados (${servs}) para tu comercio.${paso3}`,
            priority: 'high',
            destinatarioJid
          }, { tenantId: resultado.tenantId });
        }
      }
    } catch (errEnqueue) {
      console.warn('[OAuth] No se pudo encolar confirmacion WhatsApp:', errEnqueue.message);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderizarPaginaEstadoOAuth('Google conectado', `Servicios activados (${resultado.servicios.join(', ')}) para el comercio "${resultado.tenantId}". Ya puedes volver a WhatsApp.`, true));
    return;
  }

  // Endpoint de Webhook de GitHub Actions (CI/CD)
  if (req.method === 'POST' && url.pathname === '/api/webhook/github') {
    try {
      const signatureHeader = req.headers['x-hub-signature-256'] || '';
      const secret = process.env.GITHUB_WEBHOOK_SECRET || config.githubWebhookSecret || '';
      if (!secret) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Webhook no configurado: falta GITHUB_WEBHOOK_SECRET en el entorno.' }));
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      const MAX_WEBHOOK_BYTES = 1024 * 1024;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_WEBHOOK_BYTES) {
          req.destroy();
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload demasiado grande.' }));
          return;
        }
        chunks.push(buf);
      }
      const rawBody = Buffer.concat(chunks);

      const isValid = verifySignature(rawBody, signatureHeader, secret);
      if (!isValid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
        return;
      }

      const result = handleWebhookPayload(payload, true);
      res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      console.error('Error procesando /api/webhook/github:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Todos los demas endpoints requieren autenticacion por token.
  // Sin API_TOKEN configurado el API falla en seco (fail closed).
  const apiToken = process.env.API_TOKEN || config.apiToken || '';
  if (!apiToken) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'API REST deshabilitada: define API_TOKEN en el entorno para habilitarla.' }));
    return;
  }
  const authHeader = String(req.headers['authorization'] || '');
  const tokenHeader = String(req.headers['x-api-token'] || '');
  if (!compararTokenSeguro(authHeader, `Bearer ${apiToken}`) && !compararTokenSeguro(tokenHeader, apiToken)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }


  // Endpoint interno para encolar envíos de WhatsApp (ej. desde madrid-lead-outreach)
  if (req.method === 'POST' && url.pathname === '/api/send-whatsapp') {
    try {
      const data = await parsearBody(req);
      const numero = data.phone || data.jid || data.numero || '';
      const sendPromoVideo = Boolean(data.sendPromoVideo || data.send_promo_video);
      const mensaje = data.message || data.mensaje || (sendPromoVideo ? PROMO_VIDEO_CAPTION : '');
      const mediaPath = sendPromoVideo ? resolvePromoVideoPath(DATA_DIR) : null;

      if (!numero || !mensaje) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Faltan los campos "phone" (o "jid") y "message"' }));
        return;
      }

      const resultado = programarMensaje({
        numero,
        mensaje,
        mediaPath,
        inmediato: true
      });

      if (!resultado.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resultado));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resultado));
    } catch (err) {
      console.error('Error procesando /api/send-whatsapp:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }


  // Endpoint interno para notificar a David por WhatsApp (ej. respuestas de leads en Gmail)
  if (req.method === 'POST' && url.pathname === '/api/notify-david') {
    try {
      const data = await parsearBody(req);
      const mensaje = data.message || data.mensaje || '';
      if (!mensaje) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Falta el campo "message"' }));
        return;
      }
      const numeroDavid = config.userPhone;
      if (!numeroDavid) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'AUTHORIZED_USER_PHONE not configured' }));
        return;
      }
      const resultado = programarMensaje({
        numero: numeroDavid,
        mensaje,
        inmediato: true
      });
      res.writeHead(resultado.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resultado));
    } catch (err) {
      console.error('Error procesando /api/notify-david:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Endpoint de chat
  if (req.method === 'POST' && url.pathname === '/api/chat') {
    try {
      const data = await parsearBody(req);
      const mensaje = data.mensaje || data.prompt || '';

      if (!mensaje) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Falta el campo "mensaje"' }));
        return;
      }

      console.log(`[Chat] [HTTP API] Petición: "${mensaje}"`);
      const inbound = crearInboundMessage({ userId: 'api-local', text: mensaje, channel: 'api' });
      const respuesta = await procesarMensajeEntrante(inbound);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, respuesta }));
    } catch (err) {
      console.error('Error procesando /api/chat:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Endpoint de clima
  if (req.method === 'GET' && url.pathname === '/api/clima') {
    const ubicacion = url.searchParams.get('lugar') || config.weather.defaultCity;
    const momento = url.searchParams.get('momento') || 'hoy';
    const data = await consultarClima({ ubicacion, momento });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
    return;
  }

  // Endpoint de memorias (Second Brain)
  if (url.pathname === '/api/memorias') {
    if (req.method === 'GET') {
      const categoria = url.searchParams.get('categoria');
      const consulta = url.searchParams.get('buscar');
      if (consulta) {
        const resultados = buscarMemorias(consulta);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, memorias: resultados }));
      } else {
        const lista = listarMemorias(categoria);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, memorias: lista }));
      }
      return;
    }

    if (req.method === 'POST') {
      try {
        const data = await parsearBody(req);
        const resMem = guardarMemoria(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resMem));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'DELETE') {
      const criterio = url.searchParams.get('criterio') || '*';
      const resDel = olvidarMemoria(criterio);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resDel));
      return;
    }
  }

  // Endpoint de Sniper
  if (url.pathname === '/api/sniper') {
    if (req.method === 'GET') {
      const lista = listarProductosVigilados();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, productos: lista }));
      return;
    }

    if (req.method === 'POST') {
      try {
        const data = await parsearBody(req);
        const resSnip = await vigilarProducto(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resSnip));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'DELETE') {
      const criterio = url.searchParams.get('criterio') || '*';
      const resDel = cancelarVigilancia(criterio);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resDel));
      return;
    }
  }

  // Endpoint de recordatorios
  if (url.pathname === '/api/recordatorios') {
    if (req.method === 'GET') {
      const lista = listarRecordatorios();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, recordatorios: lista }));
      return;
    }

    if (req.method === 'POST') {
      try {
        const data = await parsearBody(req);
        const resRem = crearRecordatorio(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resRem));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'DELETE') {
      const criterio = url.searchParams.get('criterio') || '*';
      const resDel = cancelarRecordatorio(criterio);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resDel));
      return;
    }
  }

  // Endpoint de resumen directo de URL
  if (req.method === 'POST' && url.pathname === '/api/resumir') {
    try {
      const data = await parsearBody(req);
      const urlObjetivo = data.url;
      if (!urlObjetivo) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Falta el campo "url"' }));
        return;
      }

      const resumen = await generarResumenInteligente(urlObjetivo);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, resumen }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Endpoint de salud del sistema
  if (req.method === 'GET' && url.pathname === '/api/salud') {
    const salud = consultarSaludServidor();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, salud }));
    return;
  }

  // Endpoint de briefing
  if (req.method === 'GET' && url.pathname === '/api/briefing') {
    const texto = await generarBriefingCompleto(config.weather.defaultCity);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, briefing: texto }));
    return;
  }

  // Endpoints de sesion WhatsApp multi-comercio (QR y estado)
  const matchWaTenant = url.pathname.match(/^\/api\/tenants\/([a-zA-Z0-9_-]{1,64})\/whatsapp\/(connect|qr|session)$/);
  if (matchWaTenant) {
    const [, tidWa, accionWa] = matchWaTenant;
    if (!esTenantIdValido(tidWa) || tidWa === 'propietario') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'tenantId invalido.' }));
      return;
    }
    const depsComercio = {
      tenantRepository: contenedorCompartido.persistencia?.tenantRepository,
      controlUso: contenedorCompartido.quotaService,
      oauthTokenStore: contenedorCompartido.persistencia?.oauthTokenStore,
      businessProfileStore: contenedorCompartido.persistencia?.businessProfileStore,
      oauthEncryptionKey: process.env.OAUTH_ENCRYPTION_KEY || process.env.MEMORY_ENCRYPTION_KEY || '',
      googleClientId: process.env.GOOGLE_CLIENT_ID || '',
      publicUrlOAuth: process.env.DAVIS_PUBLIC_URL || ''
    };
    if (req.method === 'POST' && accionWa === 'connect') {
      try {
        const estado = (await consultarControlWhatsapp(`/internal/whatsapp/connect?tenantId=${encodeURIComponent(tidWa)}`, 'POST'))
          || await iniciarSesionComercio(tidWa, depsComercio);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(estado));
      } catch (errWa) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: errWa.message }));
      }
      return;
    }
    if (req.method === 'GET' && accionWa === 'qr') {
      let estadoInfo = await consultarControlWhatsapp(`/internal/whatsapp/qr?tenantId=${encodeURIComponent(tidWa)}`);
      const quiereHtml = url.searchParams.get('format') === 'html' || (req.headers.accept || '').includes('text/html');
      if (!estadoInfo) {
        estadoInfo = obtenerEstadoSesionComercio(tidWa);
        if (quiereHtml && (estadoInfo.estado === 'inactiva' || estadoInfo.estado === 'desconectado')) {
          try {
            estadoInfo = await iniciarSesionComercio(tidWa, depsComercio);
          } catch { /* mostrar estado actual si falla el arranque */ }
        }
      }
      if (quiereHtml) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderizarPaginaQrComercio(tidWa, estadoInfo));
        return;
      }
      const qrSecret = process.env.OAUTH_STATE_SECRET || process.env.MEMORY_ENCRYPTION_KEY || process.env.API_TOKEN || config.apiToken || '';
      const basePublica = (process.env.DAVIS_PUBLIC_URL || `http://${req.headers.host || '127.0.0.1:' + PUERTO}`).replace(/\/+$/, '');
      const sigQr = qrSecret ? crypto.createHmac('sha256', qrSecret).update(`qr:${tidWa}`).digest('hex').slice(0, 24) : '';
      const qrUrlPublica = sigQr ? `${basePublica}/whatsapp/qr?tenantId=${encodeURIComponent(tidWa)}&sig=${sigQr}` : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...estadoInfo, qrUrlPublica }));
      return;
    }
    if (req.method === 'DELETE' && accionWa === 'session') {
      const rClose = (await consultarControlWhatsapp(`/internal/whatsapp/session?tenantId=${encodeURIComponent(tidWa)}`, 'DELETE'))
        || await cerrarSesionComercio(tidWa);
      res.writeHead(rClose.ok ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rClose));
      return;
    }
  }

  // Endpoint de gestion y alta de Tenants
  if (url.pathname === '/api/tenants' || url.pathname === '/api/v1/tenants/register') {
    const tenantRepo = contenedorCompartido.persistencia?.tenantRepository;
    const quotaService = contenedorCompartido.quotaService;

    if (!tenantRepo) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Persistencia de tenants no disponible (SQLite requerido).' }));
      return;
    }

    if (req.method === 'GET') {
      const id = url.searchParams.get('id');
      if (id) {
        const t = tenantRepo.obtener(id);
        if (!t) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Tenant no encontrado.' }));
          return;
        }
        const plan = quotaService ? quotaService.obtenerPlan(id) : null;
        const herramientas = tenantRepo.leerPermisos(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tenant: t, plan, herramientas }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tenantsHabilitados: true }));
      return;
    }

    if (req.method === 'POST') {
      try {
        const data = await parsearBody(req);
        const { id, nombre, plan = 'demo', canal = 'whatsapp', identificador = null, herramientas = [] } = data;

        if (!id || !esTenantIdValido(id)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'id de tenant invalido o ausente.' }));
          return;
        }

        if (!esNombrePlanValido(plan) || plan === 'propietario') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'plan invalido (demo, cliente, staff).' }));
          return;
        }

        const provisionado = await provisionarTenant({
          id,
          nombre: nombre || id,
          plan,
          canal,
          identificador,
          herramientas
        }, {
          tenantRepository: tenantRepo,
          quotaService,
          qdrantSecondBrain: contenedorCompartido.qdrantSecondBrain
        });

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          tenant: {
            id: provisionado.tenantId,
            nombre: provisionado.nombre,
            plan: provisionado.plan,
            cuotaDiaria: provisionado.cuotaDiaria,
            peticionesMinuto: provisionado.peticionesMinuto,
            identificadorVinculado: provisionado.identificadorVinculado,
            qdrantColeccion: provisionado.qdrantColeccion,
            estructuraArchivos: provisionado.estructuraArchivos?.raizTenant
          }
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Ruta no encontrada' }));
}

export const server = http.createServer(handleApiRequest);

const isTest = process.env.NODE_ENV === 'test' ||
  process.argv.some(a => a.includes('--test') || a.includes('run_all'));

const isDirectRun = Boolean(
  process.argv[1] &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
   process.argv[1].endsWith('api.js'))
);

const isPm2 = typeof process.env.pm_id !== 'undefined';

if (!isTest && (isDirectRun || isPm2 || process.env.RUN_API_SERVER === 'true' || process.env.STANDALONE_API === 'true')) {
  const host=resolverHostApi();
  server.listen(PUERTO, host, () => {
    console.log(`[Web] Servidor API de Ferralith escuchando en loopback:${PUERTO}`);
  });
}
