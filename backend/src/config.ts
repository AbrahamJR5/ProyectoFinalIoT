import 'dotenv/config';
function required(name: string): string {
  const v = process.env[name];
  if (!v || v.includes('CAMBIAR')) throw new Error(`Configura ${name} localmente en backend/.env`);
  return v;
}
function number(name: string, fallback: number): number {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(v) || v < 1) throw new Error(`Valor inválido: ${name}`);
  return v;
}
export const config = {
  port: number('PORT', 3000),
  db: {host: process.env.DB_HOST ?? '127.0.0.1', port: number('DB_PORT',3306),
    database: process.env.DB_NAME ?? 'picksense', user: process.env.DB_USER ?? 'picksense_app',
    password: process.env.DB_PASSWORD_BASE64 ? Buffer.from(process.env.DB_PASSWORD_BASE64,'base64').toString('utf8') : required('DB_PASSWORD'),
    // MySQL is local: permit RSA key retrieval only on a loopback connection.
    allowPublicKeyRetrieval: ['127.0.0.1','localhost','::1'].includes(process.env.DB_HOST ?? '127.0.0.1'), connectionLimit: 8, connectTimeout: 5000},
  mqtt: {url: process.env.MQTT_URL ?? 'mqtt://127.0.0.1:1883',
    username: required('MQTT_USER'), password: required('MQTT_PASSWORD')},
  freshMs: number('DEVICE_FRESH_MS',5000),
  weightFreshMs: number('WEIGHT_FRESH_MS',1500),
  deviceId: process.env.DEVICE_ID ?? 'picksense-esp32-01',
};
