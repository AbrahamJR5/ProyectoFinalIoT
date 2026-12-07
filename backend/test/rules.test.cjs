const {test}=require('node:test');
const assert=require('node:assert/strict');
const {withdrawal,productId,operationId}=require('../dist/rules');
const id='f10e2aba-4321-4321-8321-123456789abc';
test('inferiores rechazan cualquier cantidad enviada por el cliente',()=> {
 for(const cantidad of [1,7,8,10,15,0,-1,8.5,'8',101])
  for(const modo of ['manual','predeterminado','peso'])
   assert.throws(()=>withdrawal({cantidad:100,descuento:8,fila:'inferior'},{requestId:id,cantidad,modo}),/sesión de pesaje/);
});
test('superiores aceptan solo cantidades enteras manuales sin inventario negativo',()=> {
 assert.deepEqual(withdrawal({cantidad:8,fila:'superior'},{requestId:id,cantidad:8,modo:'manual'}),{amount:8,mode:'manual'});
 for(const cantidad of [0,-1,9,1.1,'1',null,NaN]) assert.throws(()=>withdrawal({cantidad:8,fila:'superior'},{requestId:id,cantidad,modo:'manual'}));
});
test('rechaza identificadores falsos, formatos incompletos y campos fuera del contrato',()=> {
 for(const value of ['C00','C07','C1',null,"C01';DROP TABLE ps_products"]) assert.throws(()=>productId(value));
 for(const value of ['-'.repeat(36),'x'.repeat(36),null,23]) assert.throws(()=>operationId(value));
 assert.throws(()=>withdrawal({cantidad:8,fila:'superior'},{requestId:id,cantidad:1,modo:'manual',peso:20}));
});
