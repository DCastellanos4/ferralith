/**
 * tenantSelfService.js - Servicio de Autoservicio y Cuotas para Tenants (SaaS)
 *
 * Permite a los usuarios y clientes gestionar sus suscripciones, comprobar su
 * consumo de tokens en tiempo real y cambiar de plan mediante comandos directos
 * de WhatsApp o herramientas del agente.
 *
 * Strict Policy: Zero Emojis.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PLANES, NOMBRES_PLANES, esNombrePlanValido } from './tenantQuotaService.js';
import { afirmarTenantId, TENANT_PROPIETARIO, rutaDatosTenant } from '../core/tenancy.js';
import { enqueueAlert } from './alertQueueService.js';
import { obtenerFichaComercio, esFichaComercioCompleta } from './businessProfileService.js';
import { estadoConexionGoogleTenant, generarUrlsOnboardingTenant } from './tenantOAuthService.js';
import { DATA_DIR } from '../config/paths.js';

/**
 * Genera el resumen textual del estado de cuota y consumo de un tenant.
 *
 * @param {string} tenantId
 * @param {object} deps
 * @returns {string}
 */
export function consultarCuotaTexto(tenantId, deps = {}) {
  const quotaService = deps.quotaService || deps.controlUso;
  if (!quotaService || typeof quotaService.consultarConsumo !== 'function') {
    return 'El servicio de control de cuotas no se encuentra disponible temporalmente.';
  }

  try {
    const estado = quotaService.consultarConsumo(tenantId, { ahora: deps.ahora || new Date() });
    const plan = estado.plan || 'sin_plan';
    const tokensHoy = Number(estado.tokensHoy || 0).toLocaleString('es-ES');
    const limiteTokens = estado.limiteTokens === null ? 'Ilimitado' : Number(estado.limiteTokens).toLocaleString('es-ES');
    const restante = estado.restanteTokens === Infinity ? 'Ilimitado' : Number(estado.restanteTokens).toLocaleString('es-ES');
    const rpm = estado.peticionesMinuto === null ? 'Ilimitado' : `${estado.peticionesMinuto} peticiones/min`;

    return [
      'Estado de tu suscripcion Ferralith:',
      `* Plan activo: ${plan.toUpperCase()}`,
      `* Consumo hoy: ${tokensHoy} / ${limiteTokens} tokens`,
      `* Tokens restantes hoy: ${restante}`,
      `* Limite de velocidad: ${rpm}`,
      '',
      'Para ver otros planes escribe: /planes',
      'Para cambiar de plan escribe: /upgrade <nombre_plan>'
    ].join('\n');
  } catch (err) {
    console.warn('[TenantSelfService] Error consultando cuota:', err.message);
    return 'No se pudo obtener el estado de la cuota en este momento.';
  }
}

/**
 * Devuelve el catalogo de planes disponibles para autoservicio.
 *
 * @returns {string}
 */
export function listarPlanesTexto() {
  const fmt = (p) => Number(p.tokensDia).toLocaleString('es-ES');
  return [
    'Planes disponibles en Ferralith:',
    '',
    '* DEMO:',
    `  - Cuota: ${fmt(PLANES.demo)} tokens/dia`,
    `  - Velocidad: ${PLANES.demo.peticionesMinuto} peticiones/minuto`,
    '  - Acceso: Asistente WhatsApp, ficha del negocio y Google Calendar',
    '',
    '* CLIENTE (Recomendado):',
    `  - Cuota: ${fmt(PLANES.cliente)} tokens/dia`,
    `  - Velocidad: ${PLANES.cliente.peticionesMinuto} peticiones/minuto`,
    '  - Acceso: Recepcion 24/7, citas, recordatorios 2h antes y QR propio',
    '',
    '* STAFF:',
    `  - Cuota: ${fmt(PLANES.staff)} tokens/dia`,
    `  - Velocidad: ${PLANES.staff.peticionesMinuto} peticiones/minuto`,
    '  - Acceso: Alto volumen y varios negocios',
    '',
    'Para solicitar o actualizar tu plan escribe:',
    '/upgrade <nombre_plan>   (ejemplo: /upgrade cliente)'
  ].join('\n');
}

export function consultarEstadoOnboardingTexto(tenantId, deps = {}) {
  if (!tenantId || tenantId === TENANT_PROPIETARIO) {
    return 'Cuenta de propietario activa (acceso completo sin onboarding de comercio).';
  }
  const ficha = obtenerFichaComercio(tenantId, { store: deps.businessProfileStore });
  const fichaOk = esFichaComercioCompleta(ficha);
  const estadoGoogle = estadoConexionGoogleTenant({ tenantId }, {
    store: deps.oauthTokenStore,
    dataDir: deps.dataDirOAuth || deps.dataDir,
    encryptionKey: deps.oauthEncryptionKey || process.env.OAUTH_ENCRYPTION_KEY || process.env.MEMORY_ENCRYPTION_KEY || ''
  });
  const baseDir = deps.dataDir || DATA_DIR;
  const credsPath = path.join(rutaDatosTenant(baseDir, tenantId, 'wa_auth'), 'creds.json');
  const waOk = fs.existsSync(credsPath);
  const { calUrl, qrUrl } = generarUrlsOnboardingTenant({ tenantId, baseUrl: deps.publicUrlOAuth });

  const lineas = [
    `Estado de configuracion (${ficha?.nombreComercio || tenantId}):`,
    `1. Ficha del negocio: ${fichaOk ? '[OK] Completa' : '[PENDIENTE] Enviame direccion, horario y servicios (ej: Calle Sol 33, L-V 10:00-20:00, Corte 30min 15EUR)'}`,
    `2. Google Calendar: ${estadoGoogle.calendar ? '[OK] Conectado' : `[PENDIENTE] ${calUrl || 'Solicita enlace a soporte'}`}`,
    `3. WhatsApp del negocio: ${waOk ? '[OK] Conectado' : `[PENDIENTE] ${qrUrl || 'Solicita QR a soporte'}`}`
  ];
  if (fichaOk && estadoGoogle.calendar && waOk) {
    lineas.push('', 'Todo listo. Escribe desde otro movil a tu numero de negocio "¿Teneis hueco manana?" para probarlo.');
  }
  return lineas.join('\n');
}

/**
 * Ejecuta el cambio de plan solicitado por un tenant.
 *
 * @param {string} tenantId
 * @param {string} nombrePlan
 * @param {object} deps
 * @returns {string}
 */
export function procesarUpgradePlan(tenantId, nombrePlan, deps = {}) {
  afirmarTenantId(tenantId);
  const quotaService = deps.quotaService || deps.controlUso;
  if (!quotaService || typeof quotaService.asignarPlan !== 'function') {
    return 'El servicio de asignacion de planes no se encuentra disponible temporalmente.';
  }

  if (tenantId === TENANT_PROPIETARIO) {
    return 'El propietario dispone de acceso ilimitado permanente sin restricciones de cuota.';
  }

  const planLimpio = String(nombrePlan || '').trim().toLowerCase();
  if (!esNombrePlanValido(planLimpio) || planLimpio === 'propietario') {
    return `Plan no reconocido: "${nombrePlan}". Planes validos: ${NOMBRES_PLANES.filter((p) => p !== 'propietario').join(', ')}.`;
  }

  try {
    const preset = PLANES[planLimpio];
    const fnAlert = typeof deps.enqueueAlert === 'function' ? deps.enqueueAlert : enqueueAlert;
    try {
      fnAlert({
        title: `Solicitud de cambio de plan (${tenantId})`,
        details: `El tenant "${tenantId}" solicita cambiar al plan ${planLimpio.toUpperCase()}.`,
        priority: 'high'
      });
    } catch {}

    const tokensDia = Number(preset.tokensDia).toLocaleString('es-ES');
    return [
      `Solicitud de cambio al plan ${planLimpio.toUpperCase()} registrada:`,
      `* Cuota del plan: ${tokensDia} tokens/dia`,
      `* Velocidad: ${preset.peticionesMinuto} peticiones/minuto`,
      'David revisara tu solicitud y activara el plan en cuanto quede confirmado.'
    ].join('\n');
  } catch (err) {
    console.warn('[TenantSelfService] Error registrando solicitud de plan:', err.message);
    return `No se pudo registrar la solicitud de plan: ${err.message}`;
  }
}

/**
 * Intercepta y procesa comandos de autoservicio de texto antes del clasificador.
 *
 * @param {string} texto
 * @param {object} deps
 * @returns {string|null} respuesta o null si no es un comando de autoservicio
 */
export function procesarComandoAutoservicio(texto, deps = {}) {
  if (!texto || typeof texto !== 'string') return null;
  const t = texto.trim().toLowerCase();

  // /cuota o /consumo
  if (t === '/cuota' || t === '/consumo' || t === 'cuota' || t === 'consumo') {
    return consultarCuotaTexto(deps.tenantId || TENANT_PROPIETARIO, deps);
  }

  // /planes o /precios
  if (t === '/planes' || t === '/plan' || t === '/precios' || t === 'planes') {
    return listarPlanesTexto();
  }

  // /estado o /config
  if (t === '/estado' || t === '/config' || t === '/configuracion') {
    return consultarEstadoOnboardingTexto(deps.tenantId || TENANT_PROPIETARIO, deps);
  }

  // /upgrade <plan> o /cambiar-plan <plan>
  const matchUpgrade = texto.trim().match(/^\/(?:upgrade|cambiar-plan|plan)\s+([a-zA-Z0-9_\-]+)$/i);
  if (matchUpgrade) {
    return procesarUpgradePlan(deps.tenantId || TENANT_PROPIETARIO, matchUpgrade[1], deps);
  }

  return null;
}
