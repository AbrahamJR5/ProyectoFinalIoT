import { Injectable, OnModuleInit, OnModuleDestroy, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createPool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config';
import { operationId, productId, withdrawal } from './rules';

const lockName = 'picksense_backend_v1';
const json = (value: any) => typeof value === 'string' ? JSON.parse(value) : value;
const movimiento = (row: RowDataPacket) => ({
  requestId:row.request_id, producto:row.product_id, retiradas:row.cantidad, restante:row.restante, repetida:true,
});

export type SessionState = 'esperando_referencia' | 'retirando' | 'listo_para_confirmar' |
  'requiere_revision' | 'confirmado' | 'cancelado';
export type Evidence = {before?:{mean:number}; after?:{mean:number}; deltaCounts?:number};
export type Session = RowDataPacket & {
  id:string; product_id:string; owner_hash:string; state:SessionState; revision:number; quantity:number|null;
  message:string; evidence:Evidence; created_at:Date; expires_at:Date;
};

@Injectable()
export class DbService implements OnModuleInit, OnModuleDestroy {
  pool = createPool({ ...config.db, timezone:'Z' });
  private lock?: PoolConnection;

  constructor() {
    this.pool.on('connection',conn => conn.query("SET time_zone = '+00:00'"));
  }

  async onModuleInit() {
    this.lock = await this.pool.getConnection();
    const [rows] = await this.lock.query<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS acquired',[lockName]);
    if (rows[0].acquired !== 1) throw new Error('Ya existe un backend PickSense activo');
    await this.pool.query('SELECT id FROM ps_products LIMIT 1');
  }

  async onModuleDestroy() {
    if (this.lock) {
      try { await this.lock.query('SELECT RELEASE_LOCK(?)',[lockName]); }
      catch { /* Closing the connection also releases the lock. */ }
      this.lock.release();
    }
    await this.pool.end();
  }

  private async assertLock() {
    const [rows] = await this.lock!.query<RowDataPacket[]>('SELECT IS_USED_LOCK(?)=CONNECTION_ID() AS owned',[lockName]);
    if (rows[0].owned !== 1) throw new ServiceUnavailableException('Se perdió la reserva de MySQL');
  }

  private async transaction<T>(work:(conn:PoolConnection)=>Promise<T>) {
    await this.assertLock();
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally { conn.release(); }
  }

  async products() {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT id,nombre,fila,ubicacion,gpio,led,cantidad,descuento,imagen FROM ps_products ORDER BY id DESC');
    return rows;
  }

  async history() {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT m.request_id AS requestId,m.product_id AS producto,m.cantidad,m.modo,m.restante,m.created_at AS fecha,m.weight_session_id AS sesionPesaje,s.evidence,s.profile_snapshot FROM ps_movements m LEFT JOIN ps_weight_sessions s ON s.id=m.weight_session_id ORDER BY m.sequence_id DESC LIMIT 50');
    return rows.map(({evidence,profile_snapshot,...row}) => {
      const evidencia = json(evidence);
      const factor = json(profile_snapshot)?.countsPerGram;
      const grams = Number.isFinite(evidencia?.deltaCounts) && Number.isFinite(factor) && factor !== 0 ?
        evidencia.deltaCounts / factor : null;
      return {...row,evidencia,gramosRetirados:Number.isFinite(grams) ? grams : null};
    });
  }

  async session(id:string) {
    const [rows] = await this.pool.execute<Session[]>('SELECT * FROM ps_weight_sessions WHERE id=?',[id]);
    if (rows[0]) rows[0].evidence = json(rows[0].evidence);
    return rows[0] ?? null;
  }

  async activeSession() {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT active_session_id FROM ps_scales WHERE id=1');
    if (!rows[0]) throw new Error('Ejecuta infrastructure/02-pesaje.sql');
    return rows[0].active_session_id ? this.session(rows[0].active_session_id) : null;
  }

  async openSession(id:string, product:string, owner:string) {
    await this.transaction(async conn => {
      const [scales] = await conn.query<RowDataPacket[]>('SELECT active_session_id FROM ps_scales WHERE id=1 FOR UPDATE');
      if (scales[0]?.active_session_id)
        throw new ConflictException({code:'PLATAFORMA_OCUPADA',message:'La plataforma está ocupada'});
      const [products] = await conn.execute<RowDataPacket[]>('SELECT cantidad FROM ps_products WHERE id=? AND fila=\'inferior\' FOR UPDATE',[product]);
      if (!products[0] || products[0].cantidad <= 0) throw new ConflictException('Existencias insuficientes');
      const [records] = await conn.execute<RowDataPacket[]>('SELECT request_id FROM ps_movements WHERE request_id=?',[id]);
      if (records[0]) throw new ConflictException('El identificador pertenece a otro retiro');
      await conn.execute("INSERT INTO ps_weight_sessions (id,product_id,owner_hash,state,message,profile_snapshot,evidence,expires_at) VALUES (?,?,?,'esperando_referencia','Espera la referencia del HX711','{}','{}',CURRENT_TIMESTAMP(3)+INTERVAL 120 SECOND)",[id,product,owner]);
      await conn.execute('UPDATE ps_scales SET active_session_id=? WHERE id=1',[id]);
    });
    return (await this.session(id))!;
  }

  async saveSession(session:Session) {
    await this.assertLock();
    await this.pool.execute("UPDATE ps_weight_sessions SET state=?,message=?,revision=?,evidence=? WHERE id=? AND state NOT IN ('confirmado','cancelado')",
      [session.state,session.message,session.revision,JSON.stringify(session.evidence),session.id]);
  }

  async cancelSession(id:string) {
    await this.transaction(async conn => {
      await conn.query('SELECT id FROM ps_scales WHERE id=1 FOR UPDATE');
      const [rows] = await conn.execute<Session[]>('SELECT state FROM ps_weight_sessions WHERE id=? FOR UPDATE',[id]);
      if (!rows[0] || rows[0].state === 'confirmado') throw new ConflictException('La sesión no se puede cancelar');
      await conn.execute("UPDATE ps_weight_sessions SET state='cancelado',message='Sesión cancelada',quantity=NULL,revision=revision+1 WHERE id=? AND state NOT IN ('confirmado','cancelado')",[id]);
      await conn.execute('UPDATE ps_scales SET active_session_id=NULL WHERE id=1 AND active_session_id=?',[id]);
    });
  }

  async movementFor(id:string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT * FROM ps_movements WHERE weight_session_id=?',[id]);
    return rows[0] ? movimiento(rows[0]) : null;
  }

  async remove(id:string, body:any, weighed?:{session:Session; evidence:()=>Evidence}) {
    productId(id);
    const requestId = operationId(body?.requestId);
    if (!weighed) withdrawal({fila:'superior',cantidad:2147483647},body);
    return this.transaction(async conn => {
      const [scales] = await conn.query<RowDataPacket[]>('SELECT active_session_id FROM ps_scales WHERE id=1 FOR UPDATE');
      const [sessions] = await conn.execute<Session[]>('SELECT * FROM ps_weight_sessions WHERE id=? FOR UPDATE',[requestId]);
      const [products] = await conn.execute<RowDataPacket[]>('SELECT cantidad,fila FROM ps_products WHERE id=? FOR UPDATE',[id]);
      const product = products[0];
      if (!product) throw new ConflictException('Producto no inicializado');
      if (!weighed && product.fila !== 'superior') withdrawal(product as {fila:string;cantidad:number},body);
      if (!weighed && sessions[0]) throw new ConflictException('El identificador pertenece a una sesión de pesaje');

      const [records] = await conn.execute<RowDataPacket[]>('SELECT * FROM ps_movements WHERE request_id=?',[requestId]);
      if (records[0]) {
        const previous = records[0];
        if (previous.product_id !== id || previous.cantidad !== body.cantidad || previous.modo !== body.modo)
          throw new ConflictException('Este identificador ya pertenece a otra operación');
        return movimiento(previous);
      }

      const amount = body.cantidad;
      if (weighed) {
        if (scales[0]?.active_session_id !== requestId || sessions[0]?.state !== 'listo_para_confirmar' ||
            sessions[0].revision !== weighed.session.revision || sessions[0].product_id !== id || product.fila !== 'inferior')
          throw new ConflictException('La sesión ya no está lista para confirmar');
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > product.cantidad)
          throw new ConflictException('Cantidad inválida o existencias insuficientes');
        weighed.evidence();
      } else withdrawal(product as {fila:string;cantidad:number},body);

      const remaining = product.cantidad - amount;
      await conn.execute('UPDATE ps_products SET cantidad=? WHERE id=?',[remaining,id]);
      await conn.execute('INSERT INTO ps_movements (request_id,product_id,cantidad,modo,restante,weight_session_id) VALUES (?,?,?,?,?,?)',
        [requestId,id,amount,body.modo,remaining,weighed ? requestId : null]);
      if (weighed) {
        const evidence = weighed.evidence();
        await conn.execute("UPDATE ps_weight_sessions SET state='confirmado',message='Retiro registrado',quantity=?,evidence=?,confirmed_at=CURRENT_TIMESTAMP(3) WHERE id=?",
          [amount,JSON.stringify(evidence),requestId]);
        await conn.execute('UPDATE ps_scales SET active_session_id=NULL WHERE id=1');
        weighed.evidence();
      }
      return {requestId,producto:id,retiradas:amount,restante:remaining,repetida:false};
    });
  }
}

if (require.main === module) {
  const db = new DbService();
  void (async () => {
    await db.onModuleInit();
    const [command,id,reviewed] = process.argv.slice(2);
    if (command === 'cerrar-sesion' && reviewed === '--material-revisado') {
      await db.cancelSession(operationId(id));
      console.log('Sesión cancelada.');
      return;
    }
    if (command) throw new Error('Comando o confirmación inválida');
    const conn = await db.pool.getConnection();
    try {
      const sql = readFileSync(resolve(__dirname,'../../infrastructure/02-pesaje.sql'),'utf8');
      for (const query of sql.replace(/^\s*--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean))
        await conn.query(query);
      console.log('Migración de pesaje aplicada.');
    } finally { conn.release(); }
  })().catch((error:Error) => {
    console.error(error.message);
    process.exitCode=1;
  }).finally(() => db.onModuleDestroy());
}
