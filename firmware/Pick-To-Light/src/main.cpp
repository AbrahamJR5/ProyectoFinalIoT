
#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <HX711.h>
#include <esp_random.h>
#include <inttypes.h>
#include "secrets.h"


const int leds[6] = {
    4,
    5,
    6,
    7,
    8,
    9
};

bool estadoLeds[6] = {false};

const int PIR = 10;
const int HX711_DT = 11;
const int HX711_SCK = 12;


WiFiClient clienteWiFi;
PubSubClient mqtt(clienteWiFi);

const char* MQTT_CLIENT_ID =
    "picksense-esp32-01";

const char* TOPIC_ESTADO =
    "picksense/esp32/estado";

const char* TOPIC_TELEMETRIA =
    "picksense/esp32/telemetria";

const char* TOPIC_LED_COMANDO =
    "picksense/esp32/led/comando";

const char* TOPIC_LED_ESTADO =
    "picksense/esp32/led/estado";

const char* TOPIC_TARA =
    "picksense/esp32/peso/tara";

const char* TOPIC_PESO_RESULTADO =
    "picksense/esp32/peso/resultado";

const char* TOPIC_PESO_SESION =
    "picksense/esp32/peso/sesion";

const uint16_t TAMANO_BUFFER_MQTT = 1536;
bool bufferMqttListo = false;

char bootId[17] = {0};

// Una perdida de WiFi/MQTT no permite cambiar la referencia de peso.
char sesionPesaje[37] = {0};

void publicarTelemetria();

bool haySesionPesaje() {
    return sesionPesaje[0] != '\0';
}

void generarBootId() {
    uint8_t aleatorio[8];
    // Se llama despues de iniciar WiFi, que habilita la fuente RF de entropia.
    esp_fill_random(aleatorio, sizeof(aleatorio));
    for (size_t i = 0; i < sizeof(aleatorio); i++) {
        snprintf(bootId + i * 2, 3, "%02x", (unsigned int)aleatorio[i]);
    }
}


bool movimiento = false;


HX711 bascula;

// Cero mantiene peso:null; aqui no se inventan factores ni cantidades.

const double FACTOR_CALIBRACION = 0.0;


const int NUM_MUESTRAS = 10;

long muestras[NUM_MUESTRAS] = {0};

int indiceMuestra = 0;
int cantidadMuestras = 0;

int64_t sumaMuestras = 0;

long lecturaOriginal = 0;
long rangoLecturas = 0;

const long ADC_MINIMO = -8388608L;
const long ADC_MAXIMO = 8388607L;
bool adcSaturado = false;
bool hayMuestra = false;
uint64_t sampleSeq = 0;
uint32_t tareRevision = 0;

double promedio = 0.0;
double offset = 0.0;
double lectura = 0.0;
double peso = 0.0;

bool taraLista = false;
bool taraPendiente = true;
bool taraRemota = false;

unsigned long inicioTara = 0;
unsigned long ultimaMuestra = 0;


const unsigned long INTERVALO_TELEMETRIA = 500;
const unsigned long INTERVALO_MQTT = 3000;
const unsigned long INTERVALO_WIFI = 10000;

const unsigned long TIMEOUT_HX711 = 2000;
const unsigned long TIMEOUT_TARA = 5000;

unsigned long ultimaTelemetria = 0;
unsigned long ultimoIntentoMQTT = 0;
unsigned long ultimoIntentoWiFi = 0;

bool wifiConectadoAntes = false;
bool mqttConectadoAntes = false;



void apagarTodosLosLeds() {

    for (int i = 0; i < 6; i++) {
        estadoLeds[i] = false;
        digitalWrite(leds[i], LOW);
    }
}


String obtenerLedsJSON() {

    String json = "[";

    for (int i = 0; i < 6; i++) {

        json += estadoLeds[i] ? "true" : "false";

        if (i < 5) {
            json += ",";
        }
    }

    json += "]";

    return json;
}


bool publicarEstadoLeds() {

    if (!mqtt.connected()) {
        return false;
    }

    String json = "{\"leds\":";

    json += obtenerLedsJSON();
    json += "}";

    bool enviado = mqtt.publish(
        TOPIC_LED_ESTADO,
        json.c_str(),
        true
    );

    Serial0.print(
        enviado
            ? "Estado LED: "
            : "Error publicando LED: "
    );

    Serial0.println(json);

    return enviado;
}


void controlarLed(int indice, bool estado) {

    if (indice < 0 || indice >= 6) {
        return;
    }

    estadoLeds[indice] = estado;

    digitalWrite(
        leds[indice],
        estado ? HIGH : LOW
    );

    Serial0.printf(
        "LED %d: %s\n",
        indice + 1,
        estado ? "ENCENDIDO" : "APAGADO"
    );

    publicarEstadoLeds();
}


void actualizarPIR() {

    bool estadoActual =
        digitalRead(PIR) == HIGH;

    if (estadoActual != movimiento) {

        movimiento = estadoActual;

        Serial0.println(
            movimiento
                ? "PIR: Movimiento detectado"
                : "PIR: Sin movimiento"
        );
    }
}



void limpiarMuestras() {

    indiceMuestra = 0;
    cantidadMuestras = 0;
    sumaMuestras = 0;
    rangoLecturas = 0;
    adcSaturado = false;

}


bool sensorDisponible() {

    return cantidadMuestras == NUM_MUESTRAS &&
           millis() - ultimaMuestra < TIMEOUT_HX711;
}


void publicarResultadoPeso(
    bool ok,
    const char* mensaje
) {

    String json = "{\"ok\":";

    json += ok ? "true" : "false";

    json += ",\"mensaje\":\"";
    json += mensaje;
    json += "\"}";

    Serial0.println(json);

    if (mqtt.connected()) {

        bool enviado = mqtt.publish(
            TOPIC_PESO_RESULTADO,
            json.c_str(),
            false
        );

        if (!enviado) {
            Serial0.println("ERROR MQTT: resultado de peso no publicado");
        }
    }
}

bool uuidSesionValido(const byte* payload, unsigned int length) {
    if (length != 36) {
        return false;
    }
    for (unsigned int i = 0; i < length; i++) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (payload[i] != '-') return false;
        } else if (!((payload[i] >= '0' && payload[i] <= '9') ||
                     (payload[i] >= 'a' && payload[i] <= 'f'))) {
            return false;
        }
    }
    return true;
}

void gestionarSesionPesaje(const byte* payload, unsigned int length) {
    if (length == 1 && payload[0] == '-') {
        sesionPesaje[0] = '\0';
        publicarResultadoPeso(true, "Sesion de pesaje liberada");
        publicarTelemetria();
        return;
    }

    if (!uuidSesionValido(payload, length)) {
        publicarResultadoPeso(false, "Sesion invalida: se requiere UUID canonico o -");
        return;
    }

    if (haySesionPesaje()) {
        if (memcmp(sesionPesaje, payload, 36) == 0) {
            publicarResultadoPeso(true, "Sesion de pesaje ya bloqueada");
        } else {
            publicarResultadoPeso(false, "Otra sesion de pesaje mantiene el bloqueo");
        }
        publicarTelemetria();
        return;
    }

    if (taraPendiente || taraRemota || !taraLista) {
        publicarResultadoPeso(false, "No se puede iniciar sesion durante una tara");
        return;
    }

    memcpy(sesionPesaje, payload, 36);
    sesionPesaje[36] = '\0';
    publicarResultadoPeso(true, "Sesion de pesaje bloqueada; tara deshabilitada");
    publicarTelemetria();
}


void solicitarTara() {

    if (haySesionPesaje()) {
        publicarResultadoPeso(false, "Tara rechazada: hay una sesion de pesaje activa");
        return;
    }

    if (taraRemota) {

        publicarResultadoPeso(
            false,
            "Ya existe una tara en proceso"
        );

        return;
    }

    if (!sensorDisponible()) {

        publicarResultadoPeso(
            false,
            "HX711 no disponible"
        );

        return;
    }

    if (adcSaturado) {
        publicarResultadoPeso(false, "Tara rechazada: HX711 saturado");
        return;
    }

    taraPendiente = true;
    taraRemota = true;

    inicioTara = millis();

    limpiarMuestras();

    Serial0.println("HX711: Tara solicitada");
}


void cancelarTaraRemota() {

    if (!taraRemota) {
        return;
    }

    taraRemota = false;

    taraPendiente = !taraLista;

    Serial0.println(
        "HX711: Tara remota cancelada"
    );
}


void actualizarPeso() {

    unsigned long ahora = millis();


    if (taraRemota &&
        ahora - inicioTara >= TIMEOUT_TARA) {

        cancelarTaraRemota();

        publicarResultadoPeso(
            false,
            "Tiempo de espera de tara agotado"
        );
    }


    if (cantidadMuestras > 0 &&
        ahora - ultimaMuestra >= TIMEOUT_HX711) {

        limpiarMuestras();
    }


    if (!bascula.is_ready()) {
        return;
    }

    lecturaOriginal = bascula.read();

    ultimaMuestra = millis();
    hayMuestra = true;
    sampleSeq++;


    if (cantidadMuestras < NUM_MUESTRAS) {

        cantidadMuestras++;

    } else {

        sumaMuestras -= muestras[indiceMuestra];
    }

    muestras[indiceMuestra] = lecturaOriginal;

    sumaMuestras += lecturaOriginal;

    indiceMuestra++;

    if (indiceMuestra >= NUM_MUESTRAS) {
        indiceMuestra = 0;
    }

    promedio =
        (double)sumaMuestras / cantidadMuestras;


    long minimo = muestras[0];
    long maximo = muestras[0];
    adcSaturado = false;

    for (int i = 0; i < cantidadMuestras; i++) {

        if (muestras[i] <= ADC_MINIMO || muestras[i] >= ADC_MAXIMO) {
            adcSaturado = true;
        }

        if (muestras[i] < minimo) {
            minimo = muestras[i];
        }

        if (muestras[i] > maximo) {
            maximo = muestras[i];
        }
    }

    rangoLecturas = maximo - minimo;

    if (cantidadMuestras < NUM_MUESTRAS) {
        return;
    }


    if (taraPendiente && !haySesionPesaje() && !adcSaturado) {

        offset = promedio;

        taraLista = true;
        taraPendiente = false;
        tareRevision++;

        Serial0.println(
            "HX711: Tara completada"
        );

        if (taraRemota) {

            taraRemota = false;

            publicarResultadoPeso(
                true,
                "Tara completada"
            );
        }
    }


    if (taraLista) {

        lectura = promedio - offset;


        if (FACTOR_CALIBRACION != 0.0) {

            peso = lectura / FACTOR_CALIBRACION;
        }
    }
}


void publicarTelemetria() {

    const unsigned long ahora = millis();

    bool sensorListo = sensorDisponible();

    bool calibrado =
        FACTOR_CALIBRACION != 0.0;

    bool referenciaValida =
        taraLista && !taraPendiente;

    bool pesoValido =
        sensorListo &&
        referenciaValida &&
        calibrado;

    String json;

    json.reserve(896);

    json = "{";


    json += "\"movimiento\":";
    json += movimiento ? "true" : "false";


    json += ",\"sensorListo\":";
    json += sensorListo ? "true" : "false";


    json += ",\"taraLista\":";
    json += referenciaValida ? "true" : "false";

    json += ",\"taraPendiente\":";
    json += taraPendiente ? "true" : "false";


    json += ",\"calibrado\":";
    json += calibrado ? "true" : "false";


    json += ",\"lecturaOriginal\":";

    if (sensorListo) {
        json += String(lecturaOriginal);
    } else {
        json += "null";
    }


    json += ",\"promedio\":";

    if (sensorListo) {
        json += String(promedio, 2);
    } else {
        json += "null";
    }


    json += ",\"lectura\":";

    if (sensorListo && referenciaValida) {
        json += String(lectura, 2);
    } else {
        json += "null";
    }


    json += ",\"ruido\":";

    if (sensorListo) {
        json += String(rangoLecturas);
    } else {
        json += "null";
    }


    json += ",\"peso\":";

    if (pesoValido) {
        json += String(peso, 2);
    } else {
        json += "null";
    }


    json += ",\"leds\":";
    json += obtenerLedsJSON();


    json += ",\"uptime_ms\":";
    json += String(ahora);

    json += ",\"schemaVersion\":2";
    json += ",\"deviceId\":\"";
    json += MQTT_CLIENT_ID;
    json += "\",\"bootId\":\"";
    json += bootId;
    json += "\",\"sampleSeq\":";

    char secuencia[21];
    snprintf(secuencia, sizeof(secuencia), "%" PRIu64, sampleSeq);
    json += secuencia;

    json += ",\"sampleAgeMs\":";
    if (hayMuestra) {
        json += String((unsigned long)(ahora - ultimaMuestra));
    } else {
        json += "null";
    }

    json += ",\"tareRevision\":";
    json += String((unsigned long)tareRevision);
    json += ",\"adcSaturado\":";
    json += adcSaturado ? "true" : "false";
    json += ",\"sesionPesaje\":";
    if (haySesionPesaje()) {
        json += "\"";
        json += sesionPesaje;
        json += "\"";
    } else {
        json += "null";
    }

    json += "}";


    if (mqtt.connected()) {

        bool enviado = mqtt.publish(
            TOPIC_TELEMETRIA,
            json.c_str(),
            false
        );

        Serial0.print(
            enviado
                ? "MQTT TX: "
                : "ERROR MQTT TX: "
        );

    } else {

        Serial0.print("SIN MQTT: ");
    }


    Serial0.println(json);
}


void recibirMensaje(
    char* topic,
    byte* payload,
    unsigned int length
) {

    if (strcmp(topic, TOPIC_PESO_SESION) == 0) {
        gestionarSesionPesaje(payload, length);
        return;
    }


    if (strcmp(topic, TOPIC_LED_COMANDO) == 0) {

        bool valido =
            length == 5 &&
            payload[0] == 'C' &&
            payload[1] == '0' &&
            payload[2] >= '1' &&
            payload[2] <= '6' &&
            payload[3] == ':' &&
            (
                payload[4] == '0' ||
                payload[4] == '1'
            );

        if (!valido) {

            Serial0.println(
                "MQTT: Comando LED invalido"
            );

            return;
        }

        int indice = payload[2] - '1';

        bool estado = payload[4] == '1';

        controlarLed(indice, estado);

        return;
    }


    if (strcmp(topic, TOPIC_TARA) == 0) {

        if (length == 1 && payload[0] == '1') {

            solicitarTara();

        } else {

            Serial0.println(
                "MQTT: Comando de tara invalido"
            );
        }
    }
}


void iniciarWiFi() {

    WiFi.mode(WIFI_STA);

    WiFi.setAutoReconnect(true);

    WiFi.begin(
        WIFI_SSID,
        WIFI_PASSWORD
    );

    ultimoIntentoWiFi = millis();

    Serial0.print("Conectando a WiFi: ");
    Serial0.println(WIFI_SSID);
}


void gestionarWiFi() {

    if (WiFi.status() == WL_CONNECTED) {

        if (!wifiConectadoAntes) {

            wifiConectadoAntes = true;

            Serial0.println("WiFi conectado");

            Serial0.print("IP ESP32: ");
            Serial0.println(WiFi.localIP());

            Serial0.print("Intensidad WiFi: ");
            Serial0.print(WiFi.RSSI());
            Serial0.println(" dBm");

            ultimoIntentoMQTT =
                millis() - INTERVALO_MQTT;
        }

        return;
    }


    if (wifiConectadoAntes) {

        wifiConectadoAntes = false;
        mqttConectadoAntes = false;

        apagarTodosLosLeds();
        cancelarTaraRemota();

        clienteWiFi.stop();

        Serial0.println(
            "WiFi desconectado"
        );

        Serial0.println(
            "Estado seguro: LED apagados"
        );
    }


    if (millis() - ultimoIntentoWiFi >=
        INTERVALO_WIFI) {

        ultimoIntentoWiFi = millis();

        Serial0.println(
            "Reconectando WiFi..."
        );

        WiFi.reconnect();
    }
}


void gestionarMQTT() {

    if (!bufferMqttListo || WiFi.status() != WL_CONNECTED) {
        return;
    }


    if (mqtt.connected()) {

        if (mqtt.loop()) {
            return;
        }
    }


    if (mqttConectadoAntes) {

        mqttConectadoAntes = false;

        apagarTodosLosLeds();
        cancelarTaraRemota();

        clienteWiFi.stop();

        Serial0.println(
            "MQTT desconectado"
        );

        Serial0.println(
            "Estado seguro: LED apagados"
        );
    }


    if (millis() - ultimoIntentoMQTT <
        INTERVALO_MQTT) {

        return;
    }

    ultimoIntentoMQTT = millis();

    Serial0.print("Conectando a MQTT: ");
    Serial0.println(MQTT_HOST);


    bool conectado = mqtt.connect(
        MQTT_CLIENT_ID,
        MQTT_USER,
        MQTT_PASSWORD,
        TOPIC_ESTADO,
        1,
        true,
        "offline",
        true
    );

    if (!conectado) {

        Serial0.print("Error MQTT: ");
        Serial0.println(mqtt.state());

        return;
    }


    apagarTodosLosLeds();


    bool suscritoLed = mqtt.subscribe(
        TOPIC_LED_COMANDO,
        1
    );

    bool suscritoTara = mqtt.subscribe(
        TOPIC_TARA,
        1
    );

    bool suscritoSesion = mqtt.subscribe(
        TOPIC_PESO_SESION,
        1
    );

    if (!suscritoLed || !suscritoTara || !suscritoSesion) {

        Serial0.println(
            "Error de suscripcion MQTT"
        );

        clienteWiFi.stop();

        return;
    }


    if (!publicarEstadoLeds()) {

        clienteWiFi.stop();

        return;
    }


    bool estadoPublicado = mqtt.publish(
        TOPIC_ESTADO,
        "online",
        true
    );

    if (!estadoPublicado) {

        clienteWiFi.stop();

        return;
    }

    mqttConectadoAntes = true;

    Serial0.println(
        "MQTT conectado correctamente"
    );

    Serial0.println(
        "Suscrito a comandos LED, tara y sesion de pesaje"
    );
}


void setup() {


    for (int i = 0; i < 6; i++) {

        pinMode(leds[i], OUTPUT);

        digitalWrite(leds[i], LOW);
    }


    Serial0.begin(115200);

    delay(1000);

    Serial0.println();
    Serial0.println("============================");
    Serial0.println("         PICKSENSE");
    Serial0.println("     ESP32-S3 - MQTT");
    Serial0.println("============================");

    Serial0.println("Distribucion de contenedores:");
    Serial0.println("Superior: C04 - C05 - C06");
    Serial0.println("Inferior: C01 - C02 - C03");


    pinMode(PIR, INPUT);

    movimiento = digitalRead(PIR) == HIGH;


    bascula.begin(
        HX711_DT,
        HX711_SCK
    );

    Serial0.println("Sensores inicializados");


    mqtt.setServer(
        MQTT_HOST,
        MQTT_PORT
    );

    mqtt.setCallback(recibirMensaje);

    mqtt.setKeepAlive(5);

    mqtt.setSocketTimeout(2);

    bufferMqttListo = mqtt.setBufferSize(TAMANO_BUFFER_MQTT);

    if (!bufferMqttListo) {

        Serial0.println(
            "ERROR: no se pudo reservar el buffer MQTT; conexion deshabilitada"
        );
    }


    iniciarWiFi();
    generarBootId();
    Serial0.print("Arranque: ");
    Serial0.println(bootId);
}


void loop() {


    gestionarWiFi();
    gestionarMQTT();


    actualizarPIR();
    actualizarPeso();


    if (millis() - ultimaTelemetria >=
        INTERVALO_TELEMETRIA) {

        ultimaTelemetria = millis();

        publicarTelemetria();
    }

    delay(1);
}
