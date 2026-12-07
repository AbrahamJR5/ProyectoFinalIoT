# Firmware PickSense

Proyecto PlatformIO para ESP32-S3 WROOM-2 N32R16V.

## Cableado

| Fila | Contenedor o sensor | GPIO |
| --- | --- | --- |
| Superior | C04 Cables, C05 Conectores, C06 Adaptadores | 7, 8, 9 |
| Inferior | C01 Tornillos, C02 Tuercas, C03 Rondanas | 4, 5, 6 |
| Superior | Salida del PIR | 10 |
| Inferior | HX711 DOUT y SCK | 11 y 12 |

Cada LED usa una resistencia de 330 Ω en serie. El PIR se alimenta con 5 V y el HX711 con 3,3 V. Todos comparten GND.

## Compilar

Desde esta carpeta, copia `include/secrets.example.h` a `include/secrets.h`, completa la red y el broker locales y ejecuta `pio run`. El archivo de credenciales se excluye con `.gitignore`. Para consultar el monitor UART, usa `pio device monitor --baud 115200`.

La compilación comprobada con las credenciales de ejemplo ocupó **45 540 de 327 680 bytes de RAM estática** y **709 741 de 3 342 336 bytes de la partición de aplicación**.

## MQTT

El prefijo es `picksense/esp32/`. El dispositivo publica `estado`, `telemetria` y `led/estado`. El comando de LED usa `led/comando` con un valor como `C03:1` o `C03:0`. La telemetría incluye el PIR, las cuentas y el ruido del HX711, el estado de la tara y los LED.
