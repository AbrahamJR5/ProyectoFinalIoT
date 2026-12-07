import { Injectable, OnApplicationBootstrap, BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DbService, Session, SessionState } from './db.service';
import { EventsGateway } from './events.gateway';
import { MqttService, WeightSample } from './mqtt.service';
import { exactFields, operationId, productId } from './rules';

function ownerHash(token:unknown) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token))
    throw new BadRequestException('Falta el token de esta sesión');
  return createHash('sha256').update(token.toLowerCase()).digest('hex');
}

function stableWindow(samples:WeightSample[], after:number) {
  const last = samples.at(-1);
  if (!last) return null;
  let start = samples.length - 1;
  while (start >= 0 && samples[start].at > last.at - 4000) start--;
  if (start >= 0 && samples[start].index <= after) return null;
  if (start === -1 || samples.length - start < 8) return null;
  const window = samples.slice(start);
  const raw = window.map(sample => sample.raw);
  const first = window[0];
  const noise = Math.max(...window.map(sample => sample.noise));
  const range = Math.max(...raw) - Math.min(...raw);
  const drift = Math.abs(last.raw - first.raw);
  if (range > Math.max(64, noise * 2) || drift > Math.max(64,noise)) return null;
  return { mean:raw.reduce((sum,value)=>sum+value,0)/raw.length, start:first.at, end:last.at,
    index:last.index, range, noise, drift, uncertainty:Math.max(noise,range)/2+drift };
}

type Window = NonNullable<ReturnType<typeof stableWindow>>;
type Active = {session:Session; epoch:number; after:number; baseline:Window|null};
type Movement = Awaited<ReturnType<DbService['movementFor']>>;
const terminal = (session:Session) => session.state === 'confirmado' || session.state === 'cancelado';

@Injectable()
export class WeightService implements OnApplicationBootstrap {
  private active: Active | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private db:DbService, private mqtt:MqttService, private events:EventsGateway) {}

  private serial<T>(operation:()=>Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.then(()=>{},()=>{});
    return result;
  }

  async onApplicationBootstrap() {
    const session = await this.db.activeSession();
    if (!session) return;
    this.active = {session,epoch:-1,after:0,baseline:null};
    await this.change(session,'requiere_revision','El servidor se reinició. Revisa el material y cancela la sesión.');
  }

  summary() {
    const session = this.active?.session;
    return {
      activa:session ? {id:session.id,producto:session.product_id,estado:session.state,mensaje:session.message} : null,
      perfiles:Object.fromEntries(['C01','C02','C03'].map(id=>[id,{disponible:true,conteo:'captura'}])),
      plataforma:this.platformMass(),
    };
  }

  platformMass() {
    return {disponible:this.mqtt.weightFrame().ready,calibrada:false,gramosDesdeTara:null};
  }

  assertLedAllowed(id:string) {
    if (this.active && /^C0[1-3]$/.test(id) && this.active.session.product_id !== id)
      throw new ConflictException('La plataforma está reservada para otro retiro');
  }

  private view(session:Session, movement:Movement = null) {
    const evidence = session.evidence;
    return {id:session.id,producto:session.product_id,estado:session.state,mensaje:session.message,revision:session.revision,
      conteo:'captura',cantidad:session.quantity,deltaCuentas:evidence.deltaCounts ?? null,gramosRetirados:null,
      referencia:evidence.before?.mean ?? null,lecturaActual:evidence.after?.mean ?? null,
      movimiento:movement,createdAt:session.created_at,expiresAt:session.expires_at};
  }

  private async owned(id:string, token:unknown) {
    const hash = ownerHash(token);
    const session = await this.db.session(operationId(id));
    if (!session) throw new NotFoundException('Sesión no encontrada');
    if (session.owner_hash !== hash) throw new ForbiddenException('Esta sesión pertenece a otro navegador');
    if (terminal(session) && this.active?.session.id === id) this.active = null;
    return session;
  }

  private async change(session:Session, state:SessionState, message:string) {
    if (session.state === state && session.message === message) return;
    const updated = {...session,state,message,revision:session.revision+Number(state !== session.state)};
    await this.db.saveSession(updated);
    Object.assign(session,updated);
    this.events.refresh();
  }

  private measure(active:Active) {
    const frame = this.mqtt.weightFrame();
    const before = active.baseline;
    if (!frame.ready || frame.epoch !== active.epoch || !before || Date.now() >= active.session.expires_at.getTime())
      return null;
    const after = stableWindow(frame.samples,before.index);
    if (!after) return null;
    const deltaCounts = before.mean - after.mean;
    const slope = Math.max(before.drift/(before.end-before.start),after.drift/(after.end-after.start));
    const uncertainty = before.uncertainty + after.uncertainty + slope*(after.end-before.start);
    return Math.abs(deltaCounts) >= Math.max(64,6*uncertainty) ? {before,after,deltaCounts} : null;
  }

  private async update(active:Active) {
    const {session} = active;
    if (session.state === 'requiere_revision') return;
    const frame = this.mqtt.weightFrame();
    if (!frame.ready || frame.epoch !== active.epoch || Date.now() >= session.expires_at.getTime()) {
      await this.change(session,'requiere_revision','Se interrumpió el pesaje. Revisa el material y cancela la sesión.');
      return;
    }
    if (!active.baseline) {
      const baseline = stableWindow(frame.samples,active.after);
      if (!baseline) return;
      session.evidence = {before:baseline};
      await this.change(session,'retirando','Referencia lista. Retira únicamente piezas de este contenedor.');
      active.baseline = baseline;
      void this.mqtt.led(session.product_id,true).catch(()=>{});
      return;
    }
    const evidence = this.measure(active);
    session.evidence = evidence ?? {before:active.baseline};
    await this.change(session,evidence ? 'listo_para_confirmar' : 'retirando',
      evidence ? 'Cambio de carga detectado. Registra las piezas retiradas.' :
        'Espera una variación estable de carga después de retirar el material.');
  }

  async start(body:any) {
    exactFields(body,['requestId','producto','ownerToken']);
    const id = operationId(body.requestId), product = productId(body.producto), owner = ownerHash(body.ownerToken);
    if (!/^C0[1-3]$/.test(product)) throw new BadRequestException('Este contenedor utiliza retiro manual');
    return this.serial(async () => {
      const previous = await this.db.session(id);
      if (previous) {
        if (previous.product_id !== product) throw new ConflictException('Identificador usado por otro producto');
        return this.getSession(id,body.ownerToken);
      }
      const frame = this.mqtt.weightFrame();
      if (!frame.ready) throw new ServiceUnavailableException({code:'SENSOR_NO_DISPONIBLE',message:'Espera una lectura válida del HX711'});
      const session = await this.db.openSession(id,product,owner);
      this.active = {session,epoch:frame.epoch,after:frame.samples.at(-1)!.index,baseline:null};
      this.events.refresh();
      return this.view(session);
    });
  }

  private async getSession(id:string, token:unknown) {
    const session = await this.owned(id,token);
    if (session.state === 'confirmado') return this.view(session,await this.db.movementFor(session.id));
    if (session.state === 'cancelado') return this.view(session);
    if (this.active?.session.id === session.id) {
      await this.update(this.active);
      return this.view(this.active.session);
    }
    await this.change(session,'requiere_revision','Revisa el material antes de cancelar esta sesión.');
    return this.view(session);
  }

  async get(id:string, token:unknown) {
    return this.serial(()=>this.getSession(id,token));
  }

  async confirm(id:string, token:unknown, body:any) {
    return this.serial(async () => {
      const session = await this.owned(id,token);
      if (session.state === 'confirmado') return this.view(session,await this.db.movementFor(session.id));
      exactFields(body,['revision','cantidad']);
      if (!Number.isSafeInteger(body.revision) || body.revision < 0 ||
          !Number.isSafeInteger(body.cantidad) || body.cantidad < 1 || body.cantidad > 2147483647)
        throw new BadRequestException('Revisión y cantidad inválidas');
      const active = this.active;
      if (active?.session.id === session.id) await this.update(active);
      if (active?.session.id !== session.id || active.session.state !== 'listo_para_confirmar' ||
          active.session.revision !== body.revision)
        throw new ConflictException({code:'CANDIDATO_CAMBIO',message:'La lectura ya no permite confirmar este retiro'});
      const evidence = () => {
        const result = this.measure(active);
        if (!result) throw new ConflictException({code:'CANDIDATO_CAMBIO',message:'La lectura del HX711 cambió'});
        return result;
      };
      const movement = await this.db.remove(session.product_id,{requestId:session.id,cantidad:body.cantidad,modo:'manual'},
        {session:active.session,evidence});
      this.active = null;
      this.events.refresh();
      void this.mqtt.led(session.product_id,false).catch(()=>{});
      return this.view((await this.db.session(session.id))!,movement);
    });
  }

  async cancel(id:string, token:unknown, body:any) {
    exactFields(body,['materialRevisado']);
    if (body.materialRevisado !== true) throw new BadRequestException('Revisa y devuelve el material antes de cancelar');
    return this.serial(async () => {
      const session = await this.owned(id,token);
      if (session.state === 'confirmado') throw new ConflictException('El retiro ya está registrado');
      if (session.state === 'cancelado') return this.view(session);
      await this.db.cancelSession(session.id);
      if (this.active?.session.id === session.id) this.active = null;
      this.events.refresh();
      void this.mqtt.led(session.product_id,false).catch(()=>{});
      return this.view((await this.db.session(session.id))!);
    });
  }
}
