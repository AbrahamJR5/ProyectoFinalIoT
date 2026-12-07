import { BadRequestException, ConflictException } from '@nestjs/common';

export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function productId(id: string): string {
  if (typeof id !== 'string' || !/^C0[1-6]$/.test(id)) throw new BadRequestException('Producto inválido');
  return id;
}
export function operationId(id: unknown): string {
  if (typeof id !== 'string' || !UUID.test(id)) throw new BadRequestException('Identificador de operación inválido');
  return id.toLowerCase();
}
export function exactFields(body: any, fields: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== fields.length || Object.keys(body).some(k => !fields.includes(k)))
    throw new BadRequestException('Campos no admitidos o incompletos');
}
export function withdrawal(product: { cantidad: number; fila: string; descuento?: number }, body: any) {
  exactFields(body, ['requestId', 'cantidad', 'modo']);
  operationId(body.requestId);
  if (product.fila !== 'superior')
    throw new BadRequestException({ code: 'REQUIERE_PESAJE', message: 'Este contenedor requiere iniciar una sesión de pesaje desde su ficha' });
  if (body.modo !== 'manual') throw new BadRequestException('El retiro debe ser manual');
  const amount = body.cantidad;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647)
    throw new BadRequestException('Cantidad entera positiva requerida');
  if (amount > product.cantidad) throw new ConflictException('Existencias insuficientes');
  return { amount, mode: 'manual' as const };
}
