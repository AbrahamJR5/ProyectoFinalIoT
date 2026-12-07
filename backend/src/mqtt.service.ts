import { Injectable, OnModuleInit, OnModuleDestroy, ServiceUnavailableException, GatewayTimeoutException, ConflictException } from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { config } from './config';
import { EventsGateway } from './events.gateway';
import { productId } from './rules';
const base = 'picksense/esp32/';
type Waiter = {index:number; target:boolean; resolve:()=>void; reject:(e:Error)=>void; timer:NodeJS.Timeout};
export type WeightSample = {index:number; at:number; raw:number; noise:number};
@Injectable()
export class MqttService implements OnModuleInit, OnModuleDestroy {
  private client!: MqttClient;
  private lastTelemetry = 0;
  private online = false;
  private leds: boolean[] | null = null;
  private telemetry: any = null;
  private waiter?: Waiter;
  private ticker?: NodeJS.Timeout;
  private samples: WeightSample[] = [];
  private source?: {boot:string; tare:number; seq:number; at:number; receivedAt:number};
  private epoch = 0;
  private sampleIndex = 0;
  constructor(private events: EventsGateway) {}
  onModuleInit() {
    this.client = mqtt.connect(config.mqtt.url, {
      username:config.mqtt.username,password:config.mqtt.password,
      clientId:`picksense-backend-${process.pid}`, clean:true, reconnectPeriod:2000,
      connectTimeout:5000, queueQoSZero:false, resubscribe:true,
    });
    this.client.on('connect',()=> {
      this.reset();
      this.client.subscribe([base+'estado',base+'telemetria',base+'led/estado'],{qos:0}, err=> {
        if (err) console.error('No se pudo suscribir a MQTT');
      });
    });
    this.client.on('offline',()=>this.reset());
    this.client.on('close',()=>this.reset());
    this.client.on('error',()=>console.error('MQTT: conexión no disponible; revisar configuración local'));
    this.client.on('message',(topic,payload,packet)=> {
      if (payload.length > 8192) {
        if (topic === base+'telemetria' && !packet.retain) this.clearWeight();
        return;
      }
      try {
        if (topic === base+'estado') {
          this.online = payload.toString() === 'online';
          if (!this.online) this.reset();
        } else {
          const data = JSON.parse(payload.toString());
          // Retained snapshots do not establish current hardware state.
          if (packet.retain) return;
          if (topic === base+'telemetria') {
            if (!Array.isArray(data.leds) || data.leds.length !== 6 || !data.leds.every((x:any)=>typeof x==='boolean')) {
              this.clearWeight();
              return;
            }
            this.telemetry = data;
            this.lastTelemetry = Date.now();
            this.online = true;
            this.acceptWeight(data);
          }
          if (topic === base+'telemetria' || topic === base+'led/estado') {
            if (Array.isArray(data.leds) && data.leds.length === 6 && data.leds.every((x:any)=>typeof x==='boolean')) {
              this.leds = data.leds;
              const w = this.waiter;
              if (w && this.leds![w.index] === w.target && this.ready()) {
                clearTimeout(w.timer);this.waiter=undefined;w.resolve();
              }
            }
          }
        }
        this.events.refresh();
      } catch {
        if (topic === base+'telemetria' && !packet.retain) this.clearWeight();
      }
    });
    this.ticker = setInterval(()=> {
      if (!this.ready() && this.waiter) this.fail(new ServiceUnavailableException('ESP32 sin telemetría reciente; resultado LED desconocido'));
      this.events.refresh();
    },1000);
  }
  private ready() { return !!this.client?.connected && this.online && Date.now()-this.lastTelemetry < config.freshMs && this.leds !== null; }
  status() {
    const ready=this.ready();
    return {broker:!!this.client?.connected,esp32:ready,leds:ready?this.leds:null,
      ultimaTelemetria:this.lastTelemetry ? new Date(this.lastTelemetry).toISOString():null,
      telemetria:ready?this.telemetry:null,comandoPendiente:!!this.waiter};
  }
  private clearWeight() {
    if (this.source) this.epoch++;
    this.source = undefined;
    this.samples = [];
  }
  private acceptWeight(data: any) {
    const v2 = data.schemaVersion === 2;
    if ((data.schemaVersion !== undefined && !v2) || data.sensorListo !== true ||
        data.taraLista !== true || data.taraPendiente !== false ||
        ![data.promedio, data.lectura, data.ruido].every(Number.isFinite) ||
        Math.abs(data.promedio) > 8388608 || data.ruido < 0 || data.ruido > 16777215 ||
        !Number.isSafeInteger(data.uptime_ms) || data.uptime_ms < 0 ||
        (v2 && (data.deviceId !== config.deviceId || !/^[0-9a-f]{16}$/i.test(data.bootId) ||
          data.adcSaturado !== false || !Number.isSafeInteger(data.sampleSeq) || data.sampleSeq < 1 ||
          !Number.isSafeInteger(data.tareRevision) || data.tareRevision < 0 ||
          !Number.isSafeInteger(data.sampleAgeMs) || data.sampleAgeMs < 0 ||
          data.sampleAgeMs > Math.min(data.uptime_ms,1000)))) {
      this.clearWeight();
      return;
    }
    const raw = data.promedio;
    const receivedAt = this.lastTelemetry;
    const boot = v2 ? data.bootId : 'v1';
    const tare = v2 ? data.tareRevision : raw - data.lectura;
    const at = v2 ? data.uptime_ms - data.sampleAgeMs : data.uptime_ms;
    const seq = v2 ? data.sampleSeq : at;
    const previous = this.source;
    if (previous) {
      if (boot !== previous.boot || Math.abs(tare - previous.tare) > 0.05 ||
          seq < previous.seq || at < previous.at || at - previous.at > 1200 ||
          receivedAt - previous.receivedAt > config.weightFreshMs) {
        this.clearWeight();
      } else if (seq === previous.seq) {
        const sample = this.samples.at(-1)!;
        if (at !== previous.at || raw !== sample.raw || data.ruido !== sample.noise) this.clearWeight();
        return;
      } else if (at === previous.at) {
        this.clearWeight();
        return;
      }
    }
    this.source = {boot,tare,seq,at,receivedAt};
    this.samples.push({index:++this.sampleIndex,at,raw,noise:data.ruido});
    if (this.samples.length > 32) this.samples.shift();
  }
  weightFrame() {
    const ready = !!(this.ready() && this.source && Date.now() - this.source.receivedAt <= config.weightFreshMs);
    return {ready,epoch:this.epoch,samples:ready ? this.samples.slice() : []};
  }
  private fail(err: Error) {const w=this.waiter;if(w){clearTimeout(w.timer);this.waiter=undefined;w.reject(err);}}
  private reset() {this.online=false;this.lastTelemetry=0;this.leds=null;this.telemetry=null;
    this.clearWeight();
    this.fail(new ServiceUnavailableException('Conexión perdida; estado LED desconocido'));this.events.refresh();}
  async led(id: string, target: boolean) {
    productId(id);
    if (!this.ready()) throw new ServiceUnavailableException('ESP32 sin conexión reciente; comando no enviado');
    if (this.waiter) throw new ConflictException('Hay otro comando LED en curso; vuelve a intentar');
    await new Promise<void>((resolve,reject)=> {
      const timer=setTimeout(()=> {
        this.fail(new GatewayTimeoutException('Sin confirmación del firmware; comprueba el LED antes de reintentar'));
      },4000);
      this.waiter={index:Number(id.slice(1))-1,target,resolve,reject,timer};
      // QoS 0, no retained and no offline queue: never replay a stale physical command.
      this.client.publish(base+'led/comando',`${id}:${target?1:0}`,{qos:0,retain:false},err=> {
        if(err) this.fail(new ServiceUnavailableException('No se pudo enviar el comando LED'));
      });
    });
    this.events.refresh();
    return {confirmadoPorFirmware:true,producto:id,encendido:target};
  }
  async onModuleDestroy() {clearInterval(this.ticker);this.fail(new Error('Servidor detenido'));await this.client?.endAsync(true);}
}
