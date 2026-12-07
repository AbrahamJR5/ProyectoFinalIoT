import 'reflect-metadata';
import { Controller, Get, Post, Param, Body, Headers, Module, BadRequestException, Catch, ArgumentsHost, ExceptionFilter, HttpException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import express, { Request, Response, NextFunction } from 'express';
import { resolve } from 'node:path';
import { config } from './config';
import { DbService } from './db.service';
import { MqttService } from './mqtt.service';
import { EventsGateway } from './events.gateway';
import { WeightService } from './weight.service';
@Catch()
class SafeErrors implements ExceptionFilter {
  catch(error: any, host: ArgumentsHost) {
    const response=host.switchToHttp().getResponse<Response>();
    const status=error instanceof HttpException?error.getStatus():503;
    if (!(error instanceof HttpException)) console.error('Operación fallida:',error.code ?? error.name);
    const detail=error instanceof HttpException?error.getResponse():null;
    const object=detail && typeof detail==='object'?detail as any:null;
    response.status(status).json({message:object?.message ?? (error instanceof HttpException?error.message:'No se pudo completar la operación. Consulta o reintenta con el mismo identificador.'),code:object?.code});
  }
}
@Controller('api')
class ApiController {
  constructor(private db:DbService,private mqtt:MqttService,private events:EventsGateway,private weight:WeightService) {}
  @Get('snapshot') async snapshot() {
    return {productos:await this.db.products(),hardware:this.mqtt.status(),pesaje:this.weight.summary()};
  }
  @Get('historial') history() {return this.db.history();}
  @Get('health') async health() {await this.db.pool.query('SELECT 1');return {mysql:true,...this.mqtt.status(),plataforma:this.weight.platformMass()};}
  @Post('productos/:id/led') led(@Param('id') id:string,@Body() body:any) {
    if (!body || typeof body.encendido !== 'boolean' || Object.keys(body).length!==1)
      throw new BadRequestException('Se requiere encendido: true o false');
    this.weight.assertLedAllowed(id);
    return this.mqtt.led(id,body.encendido);
  }
  @Post('pesajes') startWeight(@Body() body:any) {return this.weight.start(body);}
  @Get('pesajes/:id') weightStatus(@Param('id') id:string,@Headers('x-picksense-owner') token:string) {return this.weight.get(id,token);}
  @Post('pesajes/:id/confirmar') confirmWeight(@Param('id') id:string,@Headers('x-picksense-owner') token:string,@Body() body:any) {return this.weight.confirm(id,token,body);}
  @Post('pesajes/:id/cancelar') cancelWeight(@Param('id') id:string,@Headers('x-picksense-owner') token:string,@Body() body:any) {return this.weight.cancel(id,token,body);}
  @Post('productos/:id/retiros') async remove(@Param('id') id:string,@Body() body:any) {
    const result=await this.db.remove(id,body);
    this.events.refresh();
    let led: string;
    if (result.repetida) led='Operación ya registrada. Comprueba el indicador; no se reenvió un comando.';
    else {
      try {await this.mqtt.led(id,false);led='Apagado informado por el firmware';}
      catch {led='Retiro guardado. Apagado sin confirmar; verifica el LED y apágalo desde su botón.';}
    }
    return {...result,led};
  }
}
@Module({controllers:[ApiController],providers:[DbService,MqttService,EventsGateway,WeightService]})
class AppModule {}
async function main() {
  const app=await NestFactory.create(AppModule,{bodyParser:false});
  app.use((req:Request,res:Response,next:NextFunction)=> {
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (req.method==='POST') {
      let valid=false;
      try {valid=new URL(req.headers.origin ?? '').host===req.headers.host;}catch{}
      if(!valid || !req.is('application/json')) {res.status(403).json({message:'Origen o formato no permitido'});return;}
    }
    next();
  });
  app.use(express.json({limit:'4kb'}));
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new SafeErrors());
  const frontend=resolve(__dirname,'../../frontend');
  app.use(express.static(frontend,{index:'index.html'}));
  app.use((req:Request,res:Response,next:NextFunction)=> {
    if(req.method==='GET' && req.path==='/historial') {res.sendFile(resolve(frontend,'historial.html'));return;}
    if(req.method==='GET' && /^\/producto\/C0[1-6]\/?$/.test(req.path)) res.sendFile(resolve(frontend,'index.html'));
    else next();
  });
  app.enableShutdownHooks();
  await app.listen(config.port,'0.0.0.0');
  console.log(`PickSense listo en http://localhost:${config.port}`);
}
main().catch((error:any)=> {console.error('No se pudo iniciar PickSense. Revisa .env, config/pesaje.json, MySQL, npm run migrate y que no exista otro backend activo.',error.code ?? error.message);process.exit(1);});
