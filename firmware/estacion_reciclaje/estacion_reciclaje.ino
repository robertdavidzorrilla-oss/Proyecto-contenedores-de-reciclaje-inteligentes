/* ============================================================
 *  ESTACIONES DE RECICLAJE - ESP32
 *  Papel / Carton / Plastico
 *  ------------------------------------------------------------
 *  IR      -> SOLO conteo de objetos (caida libre)
 *             DEBOUNCE_IR_MS = 50, MIN_ENTRE_OBJETOS_MS = 400, IR_IDLE_MS = 100
 *  Ultrason -> SOLO nivel de llenado (%)
 *             Margenes: Vacio=23  80%=22  Lleno=17
 *             Estado por PORCENTAJE real:
 *               <80%  normal
 *               >=80% aviso 80%
 *               >=100% lleno
 *  ------------------------------------------------------------
 *  PINES
 *    Papel     IR=13  TRIG=17  ECHO=16
 *    Carton    IR=14  TRIG=23  ECHO=22
 *    Plastico  IR=27  TRIG=33  ECHO=18
 *  ECHO del HC-SR04 con divisor 1k + 2k (5V -> 3.3V)
 *  VCC de los HC-SR04 a 5 V. GND comun con el ESP32.
 *  ------------------------------------------------------------
 *  UBICACION DINAMICA (OPCION D)
 *    El ESP32 envia su MAC como "device_id" en cada lectura.
 *    Supabase resuelve la ubicacion (laboratorios / biblioteca)
 *    desde la tabla `dispositivos`, por lo que cambiar de sede
 *    NO requiere reflashear el ESP32.
 *  ------------------------------------------------------------
 *  Monitor Serie: 115200 baud
 * ============================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>

// ====================== CONFIG WI-FI Y SUPABASE ======================

const char* WIFI_SSID = "Your SSID";
const char* WIFI_PASS = "Your Password";

const char* SUPABASE_URL = "https://gdfocbshboptplhjrnsf.supabase.co";
const char* SUPABASE_KEY = "sb_publishable_fljZACZAlYq2rH4V2KCEjA_w22PatnF";

const bool WIFI_SIN_DORMIR = true;

// Ubicacion de respaldo: solo se usa si el device_id no esta registrado
// en Supabase o si el trigger no encuentra una ubicacion asignada.
// La ubicacion real la decide Supabase segun el device_id (MAC).
const char* UBICACION_ACTUAL = "laboratorios";

// [OPCION D] MAC del ESP32, se obtiene en setup() y se envia en cada lectura.
String deviceId = "";

const int UMBRAL_ALERTA = 80;

// ====================== HARDWARE ======================

const int NUM = 3;

const char* nombreDisplay[NUM] = {"Papel", "Cartón", "Plástico"};
const char* tipoBD[NUM]        = {"papel", "carton", "plastico"};

//                       Papel  Cartón  Plástico
const int pinIR[NUM]   = {13,     14,      27};
const int pinTrig[NUM] = {17,     23,      33};
const int pinEcho[NUM] = {16,     22,      18};

// ====================== MARGENES DEL ULTRASONICO ======================
//                        Vacio 80% Lleno Hist
struct NivelConfig {
  int alturaVacioCm;
  int dist80Cm;
  int distLlenoCm;
  int histeresisCm;
};

NivelConfig cfgNivel[NUM] = {
    {23,   22,   17,   1},   // Papel
    {23,   22,   17,   1},   // Carton
    {23,   22,   17,   1},   // Plastico
};

const int PIN_LED  = 2;
const int PIN_BOOT = 0;

const unsigned long INTERVALO_MEDIDA        = 10000UL;  // PRUEBAS 10 s. Produccion 300000UL
const unsigned long ESPERA_TRAS_CONTEO      = 3000;
const unsigned long GUARDA_ENTRE_SENSORES   = 120;
const unsigned long RECORDATORIO_ALERTA_MS  = 600000UL;

// --- IR (caida libre) ---
const unsigned long DEBOUNCE_IR_MS          = 50;   // 50 ms de antirrebote
const unsigned long MIN_ENTRE_OBJETOS_MS    = 400;  // 400 ms entre objetos
const unsigned long IR_IDLE_MS              = 100;  // debe estar libre 100 ms para rearmar

// ====================== LOGICA DEL NIVEL ======================

static inline int limitarInt(int v, int lo, int hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

static inline int cmDesdeMicros(long us) {
  if (us <= 0) return -1;
  return (int)((float)us * 0.0343f / 2.0f + 0.5f);
}

static inline int porcentajeLleno(const NivelConfig& cfg, int distCm) {
  if (distCm <= 0) return 0;
  int rango = cfg.alturaVacioCm - cfg.distLlenoCm;
  if (rango <= 0) return 0;
  float p = (float)(cfg.alturaVacioCm - distCm) / (float)rango * 100.0f;
  return limitarInt((int)p, 0, 100);
}

// Estado por PORCENTAJE real:
//   >=100% lleno (2)
//   >=80%  aviso (1)
//   <80%   normal (0)
// Histeresis: si ya estabas alto, no bajas hasta 5 puntos por debajo.
static inline int estadoNivel(const NivelConfig& cfg, int estadoActual, int distCm) {
  if (distCm <= 0) return estadoActual;

  int pct = porcentajeLleno(cfg, distCm);

  if (pct >= 100) return 2;
  if (pct >= 80)  return 1;

  if (estadoActual == 2 && pct >= 95) return 2;
  if (estadoActual == 1 && pct >= 75) return 1;

  return 0;
}

static inline bool debeEnviarAlerta(int pct, int umbral,
                                    int estadoAnterior, int estadoNuevo,
                                    unsigned long msDesdeUltima,
                                    unsigned long recordatorioMs) {
  if (estadoNuevo < 1) return false;
  if (pct < umbral) return false;
  bool subio = (estadoNuevo > estadoAnterior);
  bool recordar = (msDesdeUltima >= recordatorioMs);
  return subio || recordar;
}

// ====================== ESTADO GLOBAL ======================

volatile int conteoPendiente[NUM] = {0, 0, 0};
volatile unsigned long ultimo[NUM] = {0, 0, 0};

int ultimoNivelConocido[NUM] = {0, 0, 0};
unsigned long ultimaMedida[NUM] = {0, 0, 0};
unsigned long ultimaAlerta[NUM] = {0, 0, 0};
int estado[NUM] = {0, 0, 0};

unsigned long intervaloMedida = INTERVALO_MEDIDA;

// ---------- Filtro anti-eco del ultrasonico ----------
int distFiltrada[NUM] = {-1, -1, -1};
int distCandidata[NUM] = {-1, -1, -1};
int cuentaCandidata[NUM] = {0, 0, 0};

int filtrarDistancia(int i, int d) {
  if (distFiltrada[i] < 0) { distFiltrada[i] = d; return d; }
  int dif = d - distFiltrada[i];
  if (dif < 0) dif = -dif;
  if (dif <= 2) {
    distFiltrada[i] = d;
    cuentaCandidata[i] = 0;
    distCandidata[i] = -1;
    return d;
  }
  if (distCandidata[i] > 0 && abs(d - distCandidata[i]) <= 2) {
    cuentaCandidata[i]++;
  } else {
    distCandidata[i] = d;
    cuentaCandidata[i] = 1;
  }
  if (cuentaCandidata[i] >= 3) {
    distFiltrada[i] = d;
    cuentaCandidata[i] = 0;
    distCandidata[i] = -1;
    return d;
  }
  return distFiltrada[i];
}

void reiniciarFiltro(int i) {
  distFiltrada[i] = -1;
  distCandidata[i] = -1;
  cuentaCandidata[i] = 0;
}

void reiniciarFiltros() {
  for (int i = 0; i < NUM; i++) reiniciarFiltro(i);
}

// ====================== IR: CONTEO CON FLANCOS ======================

volatile int irFlancos[NUM] = {0, 0, 0};
volatile unsigned long irUltimoFlancoMs[NUM] = {0, 0, 0};

bool irReposo[NUM];
bool irEstadoAnterior[NUM];
unsigned long irUltimoConteoMs[NUM];
unsigned long irUltimoLibreMs[NUM] = {0};

void IRAM_ATTR isrIR(void* arg) {
  int i = (int)(intptr_t)arg;
  irFlancos[i]++;
  irUltimoFlancoMs[i] = millis();
}

void actualizarIR(int i, bool detectando) {
  unsigned long ahora = millis();

  // Esperar a que la señal se estabilice después del último flanco
  if (irFlancos[i] > 0) {
    if (ahora - irUltimoFlancoMs[i] < DEBOUNCE_IR_MS) return;

    noInterrupts();
    irFlancos[i] = 0;
    interrupts();
  }

  bool anterior = irEstadoAnterior[i];
  irEstadoAnterior[i] = detectando;

  // Registrar cuándo el sensor queda libre
  if (!detectando) {
    if (anterior) irUltimoLibreMs[i] = ahora;
    return;
  }

  // Contar solo en la transición libre -> detectado
  if (!anterior) {
    if (ahora - irUltimoConteoMs[i] < MIN_ENTRE_OBJETOS_MS) return;
    if (ahora - irUltimoLibreMs[i] < IR_IDLE_MS) return;

    conteoPendiente[i] = conteoPendiente[i] + 1;
    ultimo[i] = ahora;
    irUltimoConteoMs[i] = ahora;

    Serial.printf("[IR] %s: objeto detectado (pendiente %d)\n",
                  nombreDisplay[i], conteoPendiente[i]);
  }
}

// ====================== WIFI / SUPABASE ======================

void conectarWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.printf("Conectando a Wi-Fi (%s)...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  if (WIFI_SIN_DORMIR) WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long inicio = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - inicio < 15000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("Wi-Fi conectado. IP: ");
    Serial.println(WiFi.localIP());
    Serial.printf("  senal: %d dBm\n", WiFi.RSSI());
  } else {
    Serial.println("No se pudo conectar al Wi-Fi.");
  }
}

// [OPCION D] Devuelve la MAC del ESP32 (si aun no esta inicializada, la pide).
String obtenerDeviceId() {
  if (deviceId.length() == 0) {
    deviceId = WiFi.macAddress();
  }
  return deviceId;
}

bool enviarLecturaSupabase(const char* tipoResiduo, int conteoDelta, int nivelLlenado, const char* ubicacion) {
  if (WiFi.status() != WL_CONNECTED) {
    conectarWiFi();
    if (WiFi.status() != WL_CONNECTED) return false;
  }
  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(5);
  HTTPClient http;
  String url = String(SUPABASE_URL) + "/rest/v1/lecturas_sensores";
  http.setTimeout(5000);
  http.begin(client, url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
  http.addHeader("Prefer", "return=minimal");
  String payload = "{";
  // [OPCION D] La ubicacion real se resuelve en Supabase con este device_id.
  payload += "\"device_id\":\"" + obtenerDeviceId() + "\",";
  payload += "\"tipo_residuo\":\"" + String(tipoResiduo) + "\",";
  payload += "\"conteo\":" + String(conteoDelta) + ",";
  payload += "\"nivel_llenado\":" + String(nivelLlenado) + ",";
  payload += "\"ubicacion\":\"" + String(ubicacion) + "\"";
  payload += "}";
  int httpCode = http.POST(payload);
  if (httpCode > 0) {
    Serial.printf("[Supabase] lecturas HTTP %d (%s, conteo=%d, nivel=%d%%)\n",
                  httpCode, tipoResiduo, conteoDelta, nivelLlenado);
    http.end();
    return (httpCode >= 200 && httpCode < 300);
  } else {
    Serial.printf("[Supabase] error: %s\n", http.errorToString(httpCode).c_str());
    http.end();
    return false;
  }
}

void registrarAlertaSupabase(const char* tipoResiduo, int nivelLlenado) {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(5);
  HTTPClient http;
  String url = String(SUPABASE_URL) + "/rest/v1/alertas_llenado";
  http.setTimeout(5000);
  http.begin(client, url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
  http.addHeader("Prefer", "return=minimal");
  // [OPCION D] Incluye device_id para que el trigger asigne la ubicacion.
  String payload = "{";
  payload += "\"device_id\":\"" + obtenerDeviceId() + "\",";
  payload += "\"tipo_residuo\":\"" + String(tipoResiduo) + "\",";
  payload += "\"nivel_llenado\":" + String(nivelLlenado) + ",";
  payload += "\"ubicacion\":\"" + String(UBICACION_ACTUAL) + "\"";
  payload += "}";
  int httpCode = http.POST(payload);
  Serial.printf("[Supabase] alerta HTTP %d (%s, %d%%)\n", httpCode, tipoResiduo, nivelLlenado);
  http.end();
}

// ====================== ULTRASONICO ======================

int medirUna(int i) {
  digitalWrite(pinTrig[i], LOW);
  delayMicroseconds(2);
  digitalWrite(pinTrig[i], HIGH);
  delayMicroseconds(10);
  digitalWrite(pinTrig[i], LOW);
  long duracion = pulseIn(pinEcho[i], HIGH, 30000UL);
  return cmDesdeMicros(duracion);
}

int medirDistanciaCm(int i) {
  medirUna(i);
  delay(60);
  int v[5];
  int n = 0;
  for (int k = 0; k < 5; k++) {
    int d = medirUna(i);
    if (d > 0) v[n++] = d;
    delay(60);
  }
  if (n == 0) return -1;
  for (int a = 0; a < n - 1; a++)
    for (int b = a + 1; b < n; b++)
      if (v[b] < v[a]) { int t = v[a]; v[a] = v[b]; v[b] = t; }
  return v[n / 2];
}

void revisarAlerta(int i, int d, int pct) {
  int anterior = estado[i];
  int nuevo = estadoNivel(cfgNivel[i], anterior, d);
  if (nuevo != anterior) {
    if (nuevo == 2) Serial.printf(">>> %s LLENO (%d cm / %d%%)\n", nombreDisplay[i], d, pct);
    else if (nuevo == 1 && nuevo > anterior) Serial.printf(">>> %s AVISO 80%% (%d cm / %d%%)\n", nombreDisplay[i], d, pct);
    else Serial.printf(">>> %s bajo de nivel (%d cm / %d%%)\n", nombreDisplay[i], d, pct);
    estado[i] = nuevo;
  }
  if (debeEnviarAlerta(pct, UMBRAL_ALERTA, anterior, nuevo,
                       millis() - ultimaAlerta[i], RECORDATORIO_ALERTA_MS)) {
    registrarAlertaSupabase(tipoBD[i], pct);
    ultimaAlerta[i] = millis();
  }
}

// ====================== SETUP / LOOP ======================

void setup() {
  Serial.begin(115200);
  delay(300);

  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LED, LOW);
  pinMode(PIN_BOOT, INPUT_PULLUP);

  for (int i = 0; i < NUM; i++) {
    pinMode(pinIR[i], INPUT_PULLUP);
    pinMode(pinTrig[i], OUTPUT);
    digitalWrite(pinTrig[i], LOW);
    pinMode(pinEcho[i], INPUT);

    irReposo[i] = digitalRead(pinIR[i]);
    irEstadoAnterior[i] = false;
    irFlancos[i] = 0;
    irUltimoFlancoMs[i] = 0;
    irUltimoConteoMs[i] = 0;
    irUltimoLibreMs[i] = millis();
    attachInterruptArg(pinIR[i], isrIR, (void*)(intptr_t)i, CHANGE);

    ultimaMedida[i] = millis() - intervaloMedida;
  }

  Serial.println();
  Serial.println("=== Estaciones de Reciclaje ===");
  for (int i = 0; i < NUM; i++) {
    Serial.printf("  %-9s IR=%d  TRIG=%d  ECHO=%d  |  Vacio=%d  80%%=%d Lleno=%d\n",
                  nombreDisplay[i], pinIR[i], pinTrig[i], pinEcho[i],
                  cfgNivel[i].alturaVacioCm, cfgNivel[i].dist80Cm, cfgNivel[i].distLlenoCm);
  }
  Serial.println("Vacio=23 cm | 80%=22 cm | Lleno=17 cm");
  Serial.println("Aviso 80% real a partir de ~18 cm. Lleno a 17 cm.");

  conectarWiFi();

  // [OPCION D] Identificador estable del dispositivo.
  // WiFi.macAddress() devuelve algo como AA:BB:CC:DD:EE:FF.
  deviceId = WiFi.macAddress();
  Serial.printf("Device ID (MAC): %s\n", deviceId.c_str());
  Serial.println("Registra este ID en la tabla 'dispositivos' de Supabase");
  Serial.println("para asignarle Laboratorios o Biblioteca sin reflashear.");

  Serial.println("Sistema iniciado");
}

void loop() {
  // 1) IR: conteo
  for (int i = 0; i < NUM; i++) {
    bool leido = digitalRead(pinIR[i]);
    bool detectando = (leido != irReposo[i]);
    actualizarIR(i, detectando);
  }

  // 2) Enviar conteos acumulados
  for (int i = 0; i < NUM; i++) {
    int pending;
    unsigned long lastEvent;
    noInterrupts();
    pending = conteoPendiente[i];
    lastEvent = ultimo[i];
    interrupts();

    bool quieto = (millis() - lastEvent) > ESPERA_TRAS_CONTEO;
    if (pending > 0 && quieto) {
      Serial.printf("[IR] %s: enviando +%d\n", nombreDisplay[i], pending);
      if (enviarLecturaSupabase(tipoBD[i], pending, ultimoNivelConocido[i], UBICACION_ACTUAL)) {
        noInterrupts();
        conteoPendiente[i] = conteoPendiente[i] - pending;
        interrupts();
      }
    }
  }

  // 3) Ultrasonico: nivel
  static unsigned long ultimoDisparo = 0;
  if (millis() - ultimoDisparo < GUARDA_ENTRE_SENSORES) {
    delay(20);
    return;
  }

  int elegido = -1;
  unsigned long mayorAtraso = 0;
  for (int i = 0; i < NUM; i++) {
    bool toca = (millis() - ultimaMedida[i]) > intervaloMedida;
    bool quieto = (millis() - ultimo[i]) > ESPERA_TRAS_CONTEO;
    if (toca && quieto) {
      unsigned long atraso = millis() - ultimaMedida[i];
      if (atraso > mayorAtraso) { mayorAtraso = atraso; elegido = i; }
    }
  }

  if (elegido >= 0) {
    int i = elegido;
    int d = medirDistanciaCm(i);
    if (d < 0) {
      Serial.printf("[ULTRA] %s: sin eco\n", nombreDisplay[i]);
    } else {
      d = filtrarDistancia(i, d);
      int pct = porcentajeLleno(cfgNivel[i], d);
      ultimoNivelConocido[i] = pct;
      Serial.printf("[ULTRA] %s: %d cm -> %d%% lleno\n", nombreDisplay[i], d, pct);
      revisarAlerta(i, d, pct);
      enviarLecturaSupabase(tipoBD[i], 0, pct, UBICACION_ACTUAL);
    }
    ultimaMedida[i] = millis();
    ultimoDisparo = millis();
  }

  delay(5);
}
