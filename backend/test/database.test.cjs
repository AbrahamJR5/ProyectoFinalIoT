const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('MySQL guarda un solo retiro y revierte la transacción si falla la señal', {
  skip: process.env.RUN_DB_TEST !== '1',
}, async () => {
  assert.match(process.env.DB_NAME || '', /_test$/);
  const { DbService } = require('../dist/db.service');
  const db = new DbService();
  await db.onModuleInit();
  try {
    await db.pool.query('DELETE FROM ps_movements');
    await db.pool.query('UPDATE ps_scales SET active_session_id=NULL');
    await db.pool.query('DELETE FROM ps_weight_sessions');
    await db.pool.query("UPDATE ps_products SET cantidad=100 WHERE id='C03'");
    const id = randomUUID();
    const session = await db.openSession(id, 'C03', 'a'.repeat(64));
    await assert.rejects(db.openSession(randomUUID(), 'C02', 'b'.repeat(64)), /ocupada/);
    const body = {requestId:id, cantidad:5, modo:'manual'};
    await assert.rejects(db.remove('C03', body), /sesión de pesaje/);
    session.state = 'listo_para_confirmar';
    session.revision = 2;
    await db.saveSession(session);

    let measurements = 0;
    const failDuringCommit = () => {
      if (++measurements === 3) throw Error('sensor desconectado');
      return {deltaCounts:2000};
    };
    await assert.rejects(db.remove('C03', body, {session,evidence:failDuringCommit}), /desconectado/);
    assert.equal((await db.products()).find(p => p.id === 'C03').cantidad, 100);
    assert.equal(await db.movementFor(id), null);

    const options = {session, evidence:() => ({deltaCounts:2000})};
    const results = await Promise.all([db.remove('C03', body, options), db.remove('C03', body, options)]);
    assert.equal(results.filter(result=>result.repetida).length, 1);
    assert.equal((await db.products()).find(p => p.id === 'C03').cantidad, 95);
    const [row] = await db.history();
    assert.equal(row.sesionPesaje, id);
    assert.equal(row.evidencia.deltaCounts, 2000);
    assert.equal(row.gramosRetirados, null);
    assert.equal(await db.activeSession(), null);
    await assert.rejects(db.cancelSession(id), /no se puede cancelar/);
    const another = await db.openSession(randomUUID(), 'C03', 'a'.repeat(64));
    await db.cancelSession(another.id);
    assert.equal((await db.session(another.id)).state, 'cancelado');
    assert.equal((await db.products()).find(p => p.id === 'C03').cantidad, 95);
    const manual = await db.remove('C04', {requestId:randomUUID(), cantidad:1, modo:'manual'});
    assert.equal(manual.retiradas, 1);
  } finally { await db.onModuleDestroy(); }
});
