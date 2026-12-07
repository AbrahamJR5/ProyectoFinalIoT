'use strict';
// Executes the delivered app.js, with a minimal DOM and controlled HTTP responses.
// This verifies client state/API behavior; it is not a rendering or hardware test.
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const code=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8');
const WEIGHT_KEY='picksense-pesaje-pendiente-v2';
const results=[];
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const productNames=['Tornillos','Tuercas','Rondanas','Cables','Conectores','Adaptadores'];
const clone=v=>structuredClone(v);
function state(){return {
  products:productNames.map((nombre,i)=>({id:'C0'+(i+1),nombre,fila:i<3?'inferior':'superior',
    ubicacion:'Fila '+(i<3?'inferior':'superior'),gpio:4+i,led:i+1,imagen:nombre.toLowerCase()+'.jpg',cantidad:100})),
  profiles:{C01:{disponible:true},C02:{disponible:true},C03:{disponible:true}},
  hardware:{broker:true,esp32:true,leds:Array(6).fill(false),comandoPendiente:false,
    telemetria:{movimiento:true,sensorListo:true,lectura:123,schemaVersion:2}},
  session:null,foreign:null,startMode:null,confirmMode:null,failGet:false,posts:[],gets:[]
};}
function makeSession(id){return {id,producto:'C01',estado:'esperando_referencia',mensaje:'Espera sin tocar la plataforma.',
  revision:0,cantidad:null,deltaCuentas:null,gramosRetirados:null,referencia:null,lecturaActual:123,movimiento:null,
  createdAt:'2026-12-07T01:00:00Z',expiresAt:'2026-12-07T01:10:00Z'};}
function ready(s,count=3,revision=2){Object.assign(s.session,{estado:'listo_para_confirmar',mensaje:'Cantidad estable disponible.',
  revision,cantidad:count,deltaCuentas:count*100,gramosRetirados:null,referencia:10000,lecturaActual:10000-count*100});}
function commit(s,amount=s.session.cantidad){s.products[0].cantidad-=amount;Object.assign(s.session,{estado:'confirmado',revision:s.session.revision+1,
  movimiento:{requestId:s.session.id,producto:s.session.producto,retiradas:amount,restante:s.products[0].cantidad,repetida:false}});}
function element(){return {innerHTML:'',textContent:'',hidden:false,disabled:false,value:'',events:{},
  classList:{toggle(){}},addEventListener(k,fn){this.events[k]=fn;},querySelector(){return null;},querySelectorAll(){return [];},
  setAttribute(){},prepend(){}};}
async function harness(s=state(),pathname='/producto/C01',saved={}){
  const storage=new Map(Object.entries(saved));const nodes={};
  for(const id of ['contenido','aviso','estadoConexion','pesajeProducto','sesionGlobal','recibo','manualPendiente','sensores'])nodes[id]=element();
  const input=element(),submit=element(),form=element();form.querySelector=selector=>selector==='input'?input:submit;
  const counted=element(),captureButton=element(),captureForm=element();
  captureForm.id='capturaPesaje';captureForm.querySelector=selector=>selector==='input'?counted:captureButton;
  const document={hidden:false,events:{},
    querySelector(selector){if(selector==='#cantidad')return /^\/producto\/C0[4-6]$/.test(context.location.pathname)?input:null;
      if(selector==='#retiroManual')return /^\/producto\/C0[4-6]$/.test(context.location.pathname)?form:null;
      if(selector==='#capturaPesaje')return /^\/producto\/C0[1-3]$/.test(context.location.pathname)?captureForm:null;
      return nodes[selector.slice(1)]||null;},
    getElementById(id){return nodes[id]||null;},createElement(){return element();},
    addEventListener(k,fn){this.events[k]=fn;}};
  const fakeResponse=(data,status=200)=>({ok:status>=200&&status<300,status,json:async()=>clone(data)});
  const context=vm.createContext({console,Intl,Map,Set,Uint8Array,Date,AbortController,setTimeout,clearTimeout,
    setInterval(){return 1;},clearInterval(){},document,location:{pathname,protocol:'http:',host:'picksense.local',hash:'',replace(){}},
    crypto:{getRandomValues:webcrypto.getRandomValues.bind(webcrypto)},
    sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    WebSocket:class{addEventListener(){}close(){}},confirm:()=>true,
    async fetch(url,opts={}){
      const method=opts.method||'GET',body=opts.body?JSON.parse(opts.body):null;
      if(method==='POST')s.posts.push({url,body,headers:opts.headers});
      if(url==='/api/snapshot')return fakeResponse({productos:s.products,hardware:s.hardware,pesaje:{
        activa:s.foreign||(s.session&&!['confirmado','cancelado'].includes(s.session.estado)?s.session:null),
        perfiles:s.profiles,plataforma:s.platform}});
      if(url==='/api/pesajes'&&method==='POST'){
        const mode=s.startMode;s.startMode=null;
        if(mode==='503')return fakeResponse({code:'LIBERANDO_PLATAFORMA',message:'La ESP32 libera la operación anterior'},503);
        if(!s.session)s.session={...makeSession(body.requestId),conteo:s.profiles[body.producto].conteo ?? 'sensor'};
        if(mode==='abort')throw new Error('Respuesta perdida');
        return fakeResponse(s.session);
      }
      if(/^\/api\/pesajes\/[^/]+$/.test(url)&&method==='GET'){
        s.gets.push({url,headers:opts.headers});return s.failGet?fakeResponse({message:'Sin respuesta reciente'},503):fakeResponse(s.session);}
      if(url.endsWith('/confirmar')){
        if(s.session.estado==='listo_para_confirmar')commit(s,body.cantidad ?? s.session.cantidad);
        const mode=s.confirmMode;s.confirmMode=null;if(mode==='abort')throw new Error('Respuesta perdida');
        return fakeResponse(s.session);}
      if(url.endsWith('/cancelar')){s.session.estado='cancelado';s.session.revision++;return fakeResponse(s.session);}
      const m=url.match(/^\/api\/productos\/(C0[1-6])\/(retiros|led)$/);
      if(m){const p=s.products.find(p=>p.id===m[1]);
        if(m[2]==='led'){s.hardware.leds[p.led-1]=body.encendido;return fakeResponse({encendido:body.encendido});}
        assert.ok(/^C0[4-6]$/.test(p.id),'must never send manual withdrawal for lower row');
        p.cantidad-=body.cantidad;return fakeResponse({producto:p.id,retiradas:body.cantidad,restante:p.cantidad,repetida:false});}
      return fakeResponse({message:'Unknown fixture endpoint'},404);
    }});
  vm.runInContext(code,context,{filename:'frontend/app.js'});
  const run=source=>vm.runInContext(source,context);
  const flush=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};
  await flush();
  return {s,context,nodes,storage,input,form,run,flush,captureForm,counted,
    pending:()=>JSON.parse(storage.get(WEIGHT_KEY)||'null'),
    async refresh(){await run('refresh()');await flush();},
    async own(){await run('loadOwnSession(true)');await flush();},
    async start(){await run('startWeight()');await flush();},
    html:()=>nodes.pesajeProducto.innerHTML,
    async navigate(route){context.location.pathname=route;await run('refresh()');await flush();}};
}
async function test(name,fn){const started=Date.now();try{await fn();results.push({name,status:'passed',ms:Date.now()-started});console.log('PASS '+name);}catch(error){results.push({name,status:'failed',ms:Date.now()-started,error:error.stack});throw error;}}

(async()=>{
  await test('Missing equivalence blocks only lower start; LED, PIR, dashboard and upper manual remain available',async()=>{
    const s=state();s.profiles.C01.disponible=false;const h=await harness(s);
    assert.match(h.html(),/Falta configurar la equivalencia del material de este contenedor/);
    assert.match(h.html(),/data-action="start-weight" disabled/);assert.equal(h.captureForm.hidden,true);
    await h.start();assert.equal(s.posts.length,0);
    await h.nodes.contenido.events.click({target:{closest:()=>({disabled:false,dataset:{led:'C01'}})}});await h.flush();
    assert.equal(s.hardware.leds[0],true);assert.match(h.nodes.sensores.innerHTML,/Movimiento detectado/);
    assert.match(h.nodes.sensores.innerHTML,/123 cuentas/);
    s.platform={calibrada:true,gramosDesdeTara:4.25};await h.refresh();
    assert.match(h.nodes.sensores.innerHTML,/4\.25 g/);
    s.hardware.esp32=false;await h.refresh();
    assert.doesNotMatch(h.nodes.sensores.innerHTML,/4\.25 g/);
    s.hardware.esp32=true;
    await h.navigate('/');assert.equal((h.nodes.contenido.innerHTML.match(/<article/g)||[]).length,6);
    await h.navigate('/producto/C04');assert.equal(h.form.querySelector('button').disabled,false);h.input.value='2';
    await h.nodes.contenido.events.submit({target:{id:'retiroManual'},preventDefault(){}});await h.flush();
    const post=s.posts.find(p=>p.url.endsWith('/retiros'));assert.equal(post.body.cantidad,2);assert.equal(post.body.modo,'manual');assert.match(post.body.requestId,uuidPattern);
    assert.equal(s.products[3].cantidad,98);assert.match(h.nodes.aviso.textContent,/Retiro guardado: 2 piezas/);
  });
  await test('The HX711 capture form opens only after a stable change and submits the counted quantity',async()=>{
    const s=state();s.profiles.C01.conteo='captura';const h=await harness(s);
    assert.equal(h.captureForm.hidden,true);await h.start();assert.equal(h.captureForm.hidden,true);
    Object.assign(s.session,{estado:'listo_para_confirmar',revision:2,deltaCuentas:450,cantidad:null});
    await h.own();assert.equal(h.captureForm.hidden,false);assert.match(h.html(),/450 cuentas/);
    h.counted.value='4';
    await h.nodes.contenido.events.submit({target:h.captureForm,preventDefault(){}});await h.flush();
    assert.deepEqual(s.posts.find(p=>p.url.endsWith('/confirmar')).body,{revision:2,cantidad:4});
    assert.equal(s.products[0].cantidad,96);assert.match(h.nodes.recibo.innerHTML,/validado por el HX711/);
  });
  await test('503 LIBERANDO_PLATAFORMA preserves requestId and owner token on retry',async()=>{
    const s=state();s.startMode='503';const h=await harness(s);await h.start();const before=h.pending();
    assert.equal(before.id,null);assert.match(before.requestId,uuidPattern);assert.match(before.ownerToken,/^[0-9a-f]{64}$/);
    assert.match(h.nodes.aviso.textContent,/plataforma está terminando/);
    await h.run('startWeight(true)');await h.flush();assert.deepEqual(s.posts[0].body,s.posts[1].body);
    assert.equal(h.pending().id,before.requestId);assert.equal(h.pending().ownerToken,before.ownerToken);
  });
  await test('Lost start response survives reload and resolves with the original identity',async()=>{
    const s=state();s.startMode='abort';const h=await harness(s);await h.start();const before=h.pending();
    assert.equal(before.id,null);const next=await harness(s,'/producto/C01',Object.fromEntries(h.storage));
    await next.run('startWeight(true)');await next.flush();assert.deepEqual(s.posts[0].body,s.posts[1].body);
    assert.equal(next.pending().id,before.requestId);assert.ok(s.gets.length>0);
    assert.ok(s.gets.every(g=>g.headers['X-PickSense-Owner']===before.ownerToken));
    assert.equal(JSON.stringify(next.pending()).includes('cantidad'),false);
  });
  await test('Foreign reservation exposes no confirmation, cancellation or ownership query',async()=>{
    const s=state();s.foreign={id:'11111111-1111-4111-8111-111111111111',producto:'C02',estado:'retirando',mensaje:'Ocupada'};
    const h=await harness(s);assert.match(h.nodes.sesionGlobal.innerHTML,/Plataforma inferior ocupada/);
    assert.match(h.html(),/data-action="start-weight" disabled/);assert.doesNotMatch(h.html(),/data-action="(?:confirm|cancel)-weight"/);
    await h.start();await h.own();assert.equal(s.posts.length,0);assert.equal(s.gets.length,0);
  });
  await test('Reference and removal states precede readonly count; changed revision is never confirmed',async()=>{
    const s=state();const h=await harness(s);await h.start();assert.match(h.html(),/Espera la referencia/);
    assert.match(h.html(),/data-action="confirm-weight" disabled/);
    s.session.estado='retirando';s.session.revision=1;await h.own();assert.match(h.html(),/Puedes retirar el material/);
    ready(s);await h.own();assert.match(h.html(),/<output id="cantidadCalculada">3<\/output>/);assert.doesNotMatch(h.html(),/<input/);
    assert.match(h.html(),/>Confirmar retiro<\/button>/);
    h.context.confirm=()=>{ready(s,4,3);return true;};await h.run('confirmWeight(2)');await h.flush();
    assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,0);assert.match(h.nodes.aviso.textContent,/La lectura cambió/);
    h.context.confirm=()=>true;await h.run('confirmWeight(3)');await h.flush();
    const post=s.posts.find(p=>p.url.endsWith('/confirmar'));assert.deepEqual(post.body,{revision:3});assert.equal(s.products[0].cantidad,96);
    assert.match(h.nodes.recibo.innerHTML,/4 piezas/);assert.equal(h.pending(),null);
  });
  await test('Lost confirm reply recovers committed receipt with one POST and no second deduction',async()=>{
    const s=state();const h=await harness(s);await h.start();ready(s);await h.own();s.confirmMode='abort';
    await h.run('confirmWeight(2)');await h.flush();assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,1);
    assert.equal(s.products[0].cantidad,97);assert.match(h.nodes.recibo.innerHTML,/3 piezas/);assert.equal(h.pending(),null);
    const next=await harness(s,'/producto/C01',Object.fromEntries(h.storage));await next.flush();assert.equal(s.posts.length,2);
  });
  await test('Missing own-session response hides stale count and blocks confirmation until recovery',async()=>{
    const s=state();const h=await harness(s);await h.start();ready(s);await h.own();s.failGet=true;await h.own();
    assert.match(h.html(),/<output id="cantidadCalculada">—<\/output>/);assert.match(h.html(),/data-action="confirm-weight" disabled/);
    await h.run('confirmWeight(2)');assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,0);
    s.failGet=false;await h.own();assert.match(h.html(),/<output id="cantidadCalculada">3<\/output>/);
  });
  await test('Cancellation requires review confirmation, posts only materialRevisado and leaves stock unchanged',async()=>{
    const s=state();const h=await harness(s);await h.start();s.session.estado='requiere_revision';s.session.revision=1;await h.own();
    let dialog='';h.context.confirm=text=>{dialog=text;return false;};await h.run('cancelWeight()');
    assert.match(dialog,/devolviste cualquier material/);assert.equal(s.posts.filter(p=>p.url.endsWith('/cancelar')).length,0);
    h.context.confirm=()=>true;await h.run('cancelWeight()');await h.flush();
    assert.deepEqual(s.posts.find(p=>p.url.endsWith('/cancelar')).body,{materialRevisado:true});assert.equal(s.products[0].cantidad,100);
    assert.equal(h.pending(),null);assert.match(h.nodes.recibo.innerHTML,/No se descontaron piezas/);
  });
  await test('Concurrent terminal commit during cancel dialog is resolved before any cancel POST',async()=>{
    const s=state();const h=await harness(s);await h.start();ready(s);await h.own();h.context.confirm=()=>{commit(s);return true;};
    await h.run('cancelWeight()');await h.flush();assert.equal(s.posts.filter(p=>p.url.endsWith('/cancelar')).length,0);
    assert.match(h.nodes.recibo.innerHTML,/Retiro guardado/);assert.equal(h.pending(),null);
  });
  await test('Pending confirmation after reconnect retains original revision and resolves by GET first',async()=>{
    const s=state();const h=await harness(s);await h.start();ready(s);await h.own();s.confirmMode='abort';s.failGet=true;
    await h.run('confirmWeight(2)');await h.flush();
    // The pre-confirm GET fails, so it is safe and necessary that no mutation occurs.
    assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,0);s.failGet=false;await h.own();
    // Lose the post-commit query too, then recover through a reloaded tab.
    const originalFetch=h.context.fetch;
    h.context.fetch=async(url,opts)=>{
      if(url.endsWith('/confirmar'))try{return await originalFetch(url,opts);}finally{s.failGet=true;}
      return originalFetch(url,opts);
    };
    await h.run('confirmWeight(2)');await h.flush();const pending=h.pending();
    assert.equal(pending.pendingAction,'confirmar');assert.equal(pending.pendingRevision,2);
    assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,1);assert.equal(s.products[0].cantidad,97);
    s.failGet=false;const recovered=await harness(s,'/producto/C01',Object.fromEntries(h.storage));
    await recovered.flush();assert.match(recovered.nodes.recibo.innerHTML,/3 piezas/);assert.equal(recovered.pending(),null);
    assert.equal(s.posts.filter(p=>p.url.endsWith('/confirmar')).length,1);
  });
  await test('History renders measured mass, manual and legacy origins with safe text nodes',async()=>{
    const body=fs.readFileSync(path.join(__dirname,'../historial.js'),'utf8');
    const rows=[{fecha:'2026-12-07T01:00:00Z',producto:'C01',cantidad:3,modo:'peso',restante:97,gramosRetirados:30},
      {fecha:'2026-12-07T01:01:00Z',producto:'C04',cantidad:2,modo:'manual',restante:98},
      {fecha:'2026-12-07T01:02:00Z',producto:'C03',cantidad:2,modo:'manual',sesionPesaje:'session',evidencia:{deltaCounts:-340},restante:90},
      {fecha:'2026-12-06T01:00:00Z',producto:'C02',cantidad:15,modo:'predeterminado',restante:85}];
    const node=()=>({children:[],textContent:'',append(x){this.children.push(x);},replaceChildren(x){this.children=x.children;}});
    const table=node(),status=node();const context=vm.createContext({Date,AbortController,setTimeout,clearTimeout,setInterval(){},
      fetch:async()=>({ok:true,json:async()=>rows}),document:{createElement:node,createDocumentFragment:node,
        querySelector:s=>s==='#filas'?table:status}});
    vm.runInContext(body,context);for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(table.children.length,4);
    assert.deepEqual(table.children.map(tr=>tr.children[3].textContent),['30 g','—','340 cuentas','—']);
    assert.deepEqual(table.children.map(tr=>tr.children[4].textContent),
      ['Sensor de peso','Captura manual','Captura manual con HX711','Cantidad configurada (registro anterior)']);
  });
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  const reportIndex=process.argv.indexOf('--report');
  if(reportIndex>=0 && process.argv[reportIndex+1]) fs.writeFileSync(path.resolve(process.argv[reportIndex+1]),JSON.stringify({
    scope:'Client JavaScript state and API contract, executed in Node VM with minimal DOM and controlled responses. No full-browser rendering or physical hardware validation.',
    command:'node frontend/test/state.test.cjs',results},null,2));
  console.log(results.filter(r=>r.status==='passed').length+'/'+results.length+' frontend checks passed.');
});
