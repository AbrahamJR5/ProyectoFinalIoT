# PickSense 2.2.0

Sistema IoT de ubicación y retiro de materiales con ESP32-S3, seis LED, NFC, PIR y una celda de carga con HX711. NestJS recibe la telemetría por MQTT, guarda el inventario en MySQL y avisa a los navegadores por WebSocket.

| Carpeta | Contenido |
| --- | --- |
| `backend/` | API, conexión con la ESP32 y registro de retiros |
| `frontend/` | Tablero, fichas NFC e historial |
| `infrastructure/` | Esquema y migración de MySQL |
| [`firmware/Pick-To-Light/`](firmware/Pick-To-Light/README.md) | Fuentes para ESP32-S3 y cableado |

## Ejecutar en Mac

Usa Node.js 22.12 o posterior, MySQL local y Mosquitto autenticado en el puerto 1883.

1. Para una base nueva, ejecuta `infrastructure/01-schema.sql` como administrador. En la base `picksense`, aplica `infrastructure/02-pesaje.sql`. Esta migración conserva las cantidades y el historial existentes.
2. En `backend/`, copia `.env.example` a `.env` y completa las credenciales de MySQL y MQTT de tu instalación. La cuenta `picksense_app` requiere lectura de las cuatro tablas, inserción en `ps_movements` y `ps_weight_sessions`, y actualización de `ps_products`, `ps_scales` y `ps_weight_sessions`.
3. Enciende la ESP32 con los recipientes en su posición para que el HX711 tome su tara inicial. Después ejecuta:

```sh
cd backend
npm ci --ignore-scripts
npm run build
npm start
```

Abre `http://localhost:3000` en la Mac. Desde otro dispositivo de la misma red, usa la IP de la Mac. Las etiquetas NFC apuntan a `http://IP_DE_LA_MAC:3000/producto/C01`, con el identificador de cada contenedor. El historial está en `/historial`.

## Retirar material

- **C04, C05 y C06:** captura la cantidad de piezas en la ficha. El PIR informa movimiento en la fila superior.
- **C01, C02 y C03:** abre la ficha por NFC y pulsa **Iniciar retiro**. Espera la referencia, retira solo el material seleccionado y deja que se estabilice la lectura. Cuando el HX711 confirme un cambio de carga, introduce las piezas contadas y pulsa **Confirmar retiro**.

La variación del HX711 se registra en cuentas del ADC. La plataforma inferior admite un retiro a la vez. Ante una pérdida de señal o un cambio de tara, revisa y devuelve el material antes de cancelar. Si desaparece la respuesta después de confirmar, consulta la misma sesión para recuperar el movimiento guardado.

## Verificación

Desde `backend/`, ejecuta `npm test`. La integración se comprobó con Mosquitto, MySQL de prueba y mensajes de los dos formatos de telemetría admitidos. Si ejecutas `npm run test:db`, usa una base desechable cuyo nombre termine en `_test`.
