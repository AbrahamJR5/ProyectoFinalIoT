const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

process.env.DB_PASSWORD ||= 'unused';
process.env.MQTT_USER ||= 'unused';
process.env.MQTT_PASSWORD ||= 'unused';
const { WeightService } = require('../dist/weight.service');
const { MqttService } = require('../dist/mqtt.service');

test('una sesión requiere una referencia nueva, detecta cambios y se invalida si cambia la tara', async () => {
  let stored, writes = 0;
  const db = {
    session: async id => id === stored?.id ? structuredClone(stored) : null,
    openSession: async (id, product_id, owner_hash) => {
      stored = {id,product_id,owner_hash,evidence:{},revision:0,quantity:null,state:'esperando_referencia',
        message:'Espera',expires_at:new Date(Date.now()+60000)};
      return structuredClone(stored);
    },
    saveSession: async session => { stored = structuredClone(session); },
    remove: async () => { writes++; throw Error('No se debe descontar'); },
  };
  const events = {refresh(){}};
  const mqtt = new MqttService(events);
  mqtt.client = {connected:true};
  mqtt.online = true;
  mqtt.leds = Array(6).fill(false);
  mqtt.led = async () => {};
  let uptime = 0;
  function samples(raw, count, offset = 10000) {
    for (let i=0; i<count; i++) {
      mqtt.lastTelemetry = Date.now();
      mqtt.acceptWeight({sensorListo:true,taraLista:true,taraPendiente:false,promedio:raw,
        lectura:raw-offset,ruido:1,uptime_ms:uptime+=500});
    }
  }
  const service = new WeightService(db,mqtt,events);
  const id = randomUUID(), token = 'a'.repeat(64);
  samples(20000,10);
  await service.start({requestId:id,producto:'C03',ownerToken:token});
  assert.equal((await service.get(id,token)).estado,'esperando_referencia');
  samples(20000,9);
  assert.equal((await service.get(id,token)).estado,'retirando');
  samples(20020,9);
  assert.equal((await service.get(id,token)).estado,'retirando');
  samples(17000,9);
  const ready = await service.get(id,token);
  assert.equal(ready.estado,'listo_para_confirmar');
  assert.equal(ready.deltaCuentas,3000);
  samples(17000,1,10100);
  await assert.rejects(service.confirm(id,token,{revision:ready.revision,cantidad:3}), /no permite confirmar/);
  assert.equal((await service.get(id,token)).estado,'requiere_revision');
  assert.equal(writes,0);
});
