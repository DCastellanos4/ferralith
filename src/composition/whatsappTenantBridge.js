/** Puente de chats directos tenant desde el evento Baileys del socket propio.
 * No autentica JSON recibido de HTTP ni claims de texto/metadata. Su llamador
 * es exclusivamente el listener messages.upsert de Baileys tras su sesion.
 * JID/LID exacto registrado, sin aliases inferidos ni alta automatica.
 */
import { crearInboundDesdeWhatsApp } from '../adapters/inbound/whatsapp/whatsappInboundAdapter.js';
import { crearWhatsAppChannelAdapter } from '../adapters/outbound/channels/whatsappChannelAdapter.js';
import { crearAccesoTenants } from './tenantAccess.js';
import { crearMessageProcessor } from '../core/messageProcessor.js';
import { tenantsHabilitados } from '../core/tenancy.js';
import { normalizarMarkdownWhatsApp } from '../services/textFormatService.js';
import { procesarComandoAutoservicio } from '../services/tenantSelfService.js';
import { dispararExtraccionGrafoAsincrona } from '../services/knowledgeGraphAutoExtractor.js';
import { obtenerHistorial, registrarIntercambio } from '../services/conversationHistoryService.js';
import { obtenerFichaComercio, guardarFichaComercio, formatearFichaParaPrompt, parsearOnboardingComercioTexto, esFichaComercioCompleta } from '../services/businessProfileService.js';
import { generarUrlsOnboardingTenant } from '../services/tenantOAuthService.js';
import { DATA_DIR } from '../config/paths.js';

export function crearPuenteWhatsAppTenants({ tenantRepository, limitesStore, quotaService, llmProvider, esPropietario, mcpRegistry, qdrantSecondBrain, memoryRepository, businessProfileStore, oauthTokenStore, oauthEncryptionKey, googleClientId, publicUrlOAuth } = {}) {
  const storeUso = quotaService || limitesStore;
  if (!tenantRepository || !storeUso || typeof esPropietario !== 'function') throw new TypeError('Puente WhatsApp requiere repositorios y comprobacion owner.');
  // La identidad verificada se liga al objeto inbound creado AQUI; copiar sus
  // campos o metadata no concede identidad. No se exporta el autenticador.
  const identidades = new WeakMap();
  const acceso = crearAccesoTenants({ tenantRepository, limitesStore: storeUso, quotaService: storeUso,
    autenticar: (inbound) => identidades.get(inbound) || null,
    esPropietario: () => false // owner nunca entra en este carril
  });
  const processor = crearMessageProcessor({ accesoTenants: acceso, llmProvider, mcpRegistry, qdrantSecondBrain, memoryRepository });

  async function procesar(sock, msg, ensayo = false) {
    if (!ensayo && !tenantsHabilitados()) return { gestionado: false };
    const jid = msg?.key?.remoteJid;
    if (typeof jid !== 'string' || !/^[0-9]+@(s\.whatsapp\.net|lid)$/.test(jid)
        || msg?.key?.fromMe !== false || msg.key.participant || esPropietario(jid)) return { gestionado: false };
    let tid;
    let registrada;
    try {
      registrada = tenantRepository.identidadRegistrada('whatsapp',jid);
      tid = tenantRepository.buscar('whatsapp',jid);
    } catch { return { gestionado: true }; } // no reenviar posibles datos de tenant si BD falla
    if (!registrada) return { gestionado: false };
    if (!tid || tid === 'propietario') return { gestionado: true }; // suspendido no cae al buzon owner
    // Una identidad registrada tiene carril propio aunque el payload no sea
    // texto soportado: nunca cae en handlers/buzon/automatismos del owner.
    const handled = { gestionado: true };
    const m = msg.message;
    const texto = typeof m?.conversation === 'string' ? m.conversation.trim()
      : typeof m?.extendedTextMessage?.text === 'string' ? m.extendedTextMessage.text.trim() : null;
    if (!texto) {
      if (m?.audioMessage || m?.imageMessage || m?.videoMessage || m?.documentMessage) {
        try {
          await crearWhatsAppChannelAdapter(sock).enviarTexto(jid, 'De momento por aqui solo proceso texto; escribeme los datos de tu negocio o tu consulta.');
        } catch {}
      }
      return handled;
    }

    const respuestaAutoservicio = procesarComandoAutoservicio(texto, {
      tenantId: tid,
      quotaService: storeUso,
      tenantRepository,
      businessProfileStore,
      oauthTokenStore,
      oauthEncryptionKey,
      publicUrlOAuth,
      dataDir: DATA_DIR
    });
    if (respuestaAutoservicio) {
      try {
        await crearWhatsAppChannelAdapter(sock).enviarTexto(jid, normalizarMarkdownWhatsApp(respuestaAutoservicio));
      } catch {
        console.error('[WhatsApp Tenant] No se pudo entregar la respuesta de autoservicio.');
      }
      return handled;
    }

    if (businessProfileStore && !/^\/(saltar|omitir)\b/i.test(texto)) {
      const fichaActual = obtenerFichaComercio(tid, { store: businessProfileStore });
      if (!esFichaComercioCompleta(fichaActual)) {
        const parsed = parsearOnboardingComercioTexto(texto, fichaActual?.nombreComercio || '');
        const tieneDatos = Boolean(parsed.ubicacion || parsed.horarioTexto || (Array.isArray(parsed.servicios) && parsed.servicios.length > 0));
        if (tieneDatos) {
          const guardada = guardarFichaComercio(tid, parsed, { store: businessProfileStore });
          if (guardada.ok && esFichaComercioCompleta(guardada.ficha)) {
            const { calUrl } = generarUrlsOnboardingTenant({ tenantId: tid, baseUrl: publicUrlOAuth });
            const msgPaso2 = [
              'Ficha guardada:',
              formatearFichaParaPrompt(guardada.ficha),
              '',
              calUrl ? `Paso 2/3 - Conecta tu Google Calendar en 1 clic:\n${calUrl}` : 'Paso 2/3 - Escribe /estado para ver tu enlace de Google Calendar.',
              '(Si necesitas corregir algo, indicalo; cuando termines Calendar, te enviaremos el QR de tu WhatsApp.)'
            ].join('\n');
            await crearWhatsAppChannelAdapter(sock).enviarTexto(jid, msgPaso2).catch(() => {});
            return handled;
          }
          if (guardada.ok) {
            const falta = [
              !guardada.ficha.ubicacion ? 'direccion' : null,
              !guardada.ficha.horarioTexto ? 'horario' : null,
              !(guardada.ficha.servicios?.length > 0) ? 'servicios con duracion y precio' : null
            ].filter(Boolean).join(', ');
            await crearWhatsAppChannelAdapter(sock).enviarTexto(
              jid,
              `Datos guardados parcialmente. Aun falta: ${falta}.\nEjemplo: "Calle Sol 33, L-V 10:00-14:00 y 17:00-20:00, Corte de pelo 30min 15EUR"`
            ).catch(() => {});
            return handled;
          }
        }
      }
    }

    const inbound = crearInboundDesdeWhatsApp({ msg, texto, remoteJid: jid });
    identidades.set(inbound,Object.freeze({canal:'whatsapp',identificador:jid}));
    let respuesta;
    const historial = obtenerHistorial(jid, { tenantId: tid }).slice(-10);
    try {
      const opciones = {
        ...(businessProfileStore ? { businessProfileStore } : {}),
        ...(oauthTokenStore ? { oauthTokenStore } : {}),
        ...(oauthEncryptionKey ? { oauthEncryptionKey } : {}),
        ...(googleClientId ? { googleClientId } : {}),
        ...(publicUrlOAuth ? { publicUrlOAuth } : {}),
      };
      respuesta = await (ensayo ? processor.procesarMensajeEnAmbito : processor.procesarMensajeEntrante)(inbound, { historial, opciones });
      if (typeof respuesta === 'string' && respuesta.trim()) {
        try { registrarIntercambio(jid, texto, respuesta, { tenantId: tid }); } catch {}
        dispararExtraccionGrafoAsincrona(texto, respuesta, { tenantId: tid });
      }
    } catch (err) {
      console.error('[WhatsApp Tenant] Error procesando mensaje:', err?.message || err);
      // Nunca exponer al tenant errores con detalles de proveedor/host.
      respuesta = 'No he podido completar la consulta ahora mismo.';
    } finally { identidades.delete(inbound); }
    // Revalidacion posterior a la espera. No enviar datos si la identidad fue
    // revocada/reasignada ni si se cerro el gate. No es una transaccion con red.
    if (!ensayo && !tenantsHabilitados()) return handled;
    try { if (tenantRepository.buscar('whatsapp',jid) !== tid) return handled; } catch { return handled; }
    if (typeof respuesta !== 'string' || !respuesta.trim()) return handled;
    try {
      await crearWhatsAppChannelAdapter(sock).enviarTexto(jid,normalizarMarkdownWhatsApp(respuesta));
    } catch {
      // No reenviar al owner ni cambiar destino cuando falla la respuesta.
      console.error('[WhatsApp Tenant] No se pudo entregar la respuesta al chat de origen.');
    }
    return handled;
  }
  return Object.freeze({
    procesar: (sock,msg) => procesar(sock,msg,false),
    // Solo ensayo interno igual que consultarFerralithEnAmbito: no instalado en
    // listener/API, no interruptor de entorno ni parametro de mensaje.
    procesarEnAmbito: (sock,msg) => procesar(sock,msg,true)
  });
}
