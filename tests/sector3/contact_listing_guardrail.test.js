import test from 'node:test';
import assert from 'node:assert/strict';
import { analizarIntencion } from '../../src/core/ferralithAgent.js';
import { validarMensajeSalida, guardHallucinations } from '../../src/services/preSendGuardrailService.js';

test('Enrutador reconoce intencion de listar contactos por lenguaje natural', () => {
  const frases = [
    'dime los contactos que tengo',
    'que contactos tenemos guardados?',
    'mis contactos',
    'listar contactos',
    'ver mis contactos',
    'contactos guardados'
  ];

  for (const f of frases) {
    const res = analizarIntencion(f);
    assert.strictEqual(res.safetyNet, false, `Frase "${f}" no debe caer en safety net`);
    assert.ok(res.intenciones.includes('contactos') || res.intenciones.includes('cerebro'), `Frase "${f}" debe tener intencion contactos o cerebro`);
    const nombresTools = res.herramientas.map((h) => h.function.name);
    assert.ok(nombresTools.includes('listar_contactos'), `Frase "${f}" debe incluir herramienta listar_contactos`);
  }
});

test('validarMensajeSalida no censura telefonos de contactos conocidos', () => {
  const textoRespuesta = [
    'Contactos guardados:',
    '- Contacto A: +34 600 000 002',
    '- Contacto B: +34600000003',
    '- Contacto C: +34 600 00 00 04',
    '- Contacto D: 600000005'
  ].join('\n');

  const contexto = {
    chatId: '34600000001@s.whatsapp.net',
    contactosConocidos: [
      { nombre: 'Contacto A', telefono: '+34600000002' },
      { nombre: 'Contacto B', telefono: '+34600000003' },
      { nombre: 'Contacto C', telefono: '+34 600 00 00 04' },
      { nombre: 'Contacto D', telefono: '600000005' }
    ]
  };

  const res = validarMensajeSalida(textoRespuesta, contexto);
  assert.strictEqual(res.textoFinal.includes('[NUMERO_NO_VERIFICADO]'), false);
  assert.ok(res.textoFinal.includes('600000005'));
  assert.ok(res.textoFinal.includes('+34600000003'));
  assert.strictEqual(res.correccionesAplicadas.length, 0);
});

test('guardHallucinations acepta telefonos formateados con espacios desde resultados de herramientas', () => {
  const textoRespuesta = 'El contacto C es +34 600 00 00 04 y el D es 600000005.';
  const contexto = {
    destinatario: '34600000001@s.whatsapp.net',
    traza: {
      reactSteps: [
        {
          phase: 'observe',
          toolResults: [
            {
              id: 'call_1',
              name: 'listar_contactos',
              result: 'Tus contactos:\n- Contacto C: +34 600 00 00 04\n- Contacto D: 600000005'
            }
          ]
        }
      ]
    }
  };

  const res = guardHallucinations(textoRespuesta, contexto);
  assert.strictEqual(res.huboCorreccion, false);
  assert.strictEqual(res.textoModificado.includes('[NUMERO_NO_VERIFICADO]'), false);
});
