/*
 * ============================================================================
 * WildGuard — Bench Test Sketch 2: AI-Thinker ESP32-CAM
 * Captures JPEG -> Sends to WildGuard Backend (Roboflow AI + Supabase) ->
 * Prints Output to Serial Monitor -> Replies to DevKit V1 -> Updates Webpage!
 * ============================================================================
 *
 * ARDUINO IDE SETTINGS:
 *   - Board            : "AI Thinker ESP32-CAM"
 *   - Partition Scheme : "Huge APP (3MB No OTA/1MB SPIFFS)"
 *   - PSRAM            : Enabled
 *   - Library Required : ArduinoJson (v7.x) by Benoit Blanchon
 *
 * WIRING TO ESP32 DEVKIT V1 (Only 3 Wires!):
 *   - ESP32-CAM GPIO 14 (RX1) <--- DevKit V1 GPIO 17 (TX2)
 *   - ESP32-CAM GPIO 15 (TX1) ---> DevKit V1 GPIO 16 (RX2)
 *   - ESP32-CAM GND           ---- DevKit V1 GND (Common Ground)
 *   - ESP32-CAM 5V            <--- Stable 5V (at least 1A–2A USB/adapter)
 *
 * NOTE ON SERIAL MONITOR:
 *   Because DevKit V1 connects on GPIO 14/15 (Serial1), the ESP32-CAM USB
 *   Serial Monitor (115200 baud) stays completely free! You can ALSO type 'c'
 *   directly in the ESP32-CAM Serial Monitor to test standalone.
 *
 * HOW IT CONNECTS TO THE WEBPAGE:
 *   Point API_HOST below to your deployed WildGuard backend host (without
 *   https://):
 *     - Option A: Your Vercel FastAPI backend (e.g. "wildguard-api.vercel.app")
 *     - Option B: Your published WildGuard web app host
 *     - Option C: Local PC running WildGuard (set USE_HTTPS=false, API_PORT=3000,
 *                 API_HOST="192.168.1.xxx")
 *
 *   When ESP32-CAM POSTs to /api/detect with dry_run=false:
 *     1. Backend runs Two-Stage Roboflow Wildlife AI (animal-detection-9dl1v/1 + coco/9)
 *     2. If wildlife is detected, backend uploads the JPEG photo to Supabase
 *        Storage (wildlife-images) and inserts an ACTIVE alert row
 *     3. Your WildGuard webpage receives the real-time alert and immediately
 *        displays the captured photo, pulses the map marker, and logs it!
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include "esp_camera.h"

// ============================================================================
// 1. UPDATE THESE SETTINGS BEFORE FLASHING
// ============================================================================
const char    *WIFI_SSID          = "YOUR_WIFI_SSID";
const char    *WIFI_PASSWORD      = "YOUR_WIFI_PASSWORD";

// Hostname ONLY (no "https://" and no trailing slash)
// Deploy backend/api/index.py to Vercel OR publish your WildGuard app and paste its host here:
const char    *API_HOST           = "your-wildguard-backend.vercel.app";
const uint16_t API_PORT           = 443;
const char    *API_PATH           = "/api/detect";
const bool     USE_HTTPS          = true;

// Roadside node info shown on the webpage map & history
const char    *NODE_ID            = "NODE-01";
const float    NODE_LATITUDE      = 12.8007f;
const float    NODE_LONGITUDE     = 77.5770f;
const float    CONFIDENCE_THRESH  = 0.55f;

// Set to "ensemble" (recommended, prevents empty-road false alarms) or "roboflow"
const char    *AI_ENGINE          = "ensemble";
// ============================================================================

// Dedicated UART1 pins to ESP32 DevKit V1 (keeps USB Serial Monitor free!)
constexpr int      PIN_DEVKIT_RX1 = 14;  // Connects to DevKit GPIO 17 (TX2)
constexpr int      PIN_DEVKIT_TX1 = 15;  // Connects to DevKit GPIO 16 (RX2)
constexpr uint8_t  FLASH_LED_PIN  = 4;
constexpr uint32_t SERIAL_BAUD    = 115200;

// AI-Thinker ESP32-CAM Camera Pins
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27
#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

HardwareSerial DevKitSerial(1);
String devkitRxBuf = "";

void sendLogToBoth(const String &msg) {
  Serial.println("[ESP32-CAM] " + msg);
  DevKitSerial.println("LOG:" + msg);
}

bool initCamera() {
  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;
  config.pin_d0       = Y2_GPIO_NUM;
  config.pin_d1       = Y3_GPIO_NUM;
  config.pin_d2       = Y4_GPIO_NUM;
  config.pin_d3       = Y5_GPIO_NUM;
  config.pin_d4       = Y6_GPIO_NUM;
  config.pin_d5       = Y7_GPIO_NUM;
  config.pin_d6       = Y8_GPIO_NUM;
  config.pin_d7       = Y9_GPIO_NUM;
  config.pin_xclk     = XCLK_GPIO_NUM;
  config.pin_pclk     = PCLK_GPIO_NUM;
  config.pin_vsync    = VSYNC_GPIO_NUM;
  config.pin_href     = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn     = PWDN_GPIO_NUM;
  config.pin_reset    = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size   = FRAMESIZE_VGA; // 640x480
  config.jpeg_quality = 12;            // Crisp quality, fast upload (~25-45 KB)
  config.fb_count     = 1;
  config.grab_mode    = CAMERA_GRAB_LATEST;

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[ESP32-CAM] Camera init failed: 0x%x\n", err);
    return false;
  }

  sensor_t *s = esp_camera_sensor_get();
  if (s != nullptr) {
    s->set_brightness(s, 0);
    s->set_contrast(s, 1);
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
    s->set_exposure_ctrl(s, 1);
    s->set_aec2(s, 1);
    s->set_gain_ctrl(s, 1);
  }
  return true;
}

bool ensureWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;

  sendLogToBoth(String("Connecting to Wi-Fi: ") + WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - start) < 15000UL) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    sendLogToBoth("Wi-Fi Connected! IP: " + WiFi.localIP().toString());
    return true;
  }
  sendLogToBoth("Wi-Fi connection failed!");
  return false;
}

String buildFormField(const String &boundary, const String &name, const String &value) {
  return "--" + boundary + "\r\n" +
         "Content-Disposition: form-data; name=\"" + name + "\"\r\n\r\n" +
         value + "\r\n";
}

String captureAndSendToBackend() {
  if (!ensureWiFi()) {
    return "ERROR:Wi-Fi not connected";
  }

  // Discard 1 stale buffered frame so we get the freshest camera frame
  camera_fb_t *stale = esp_camera_fb_get();
  if (stale) esp_camera_fb_return(stale);

  // Brief flash pulse for clear capture (comment out if testing in bright room)
  digitalWrite(FLASH_LED_PIN, HIGH);
  delay(80);
  camera_fb_t *fb = esp_camera_fb_get();
  digitalWrite(FLASH_LED_PIN, LOW);

  if (!fb) {
    return "ERROR:Camera frame capture failed";
  }

  sendLogToBoth("Captured VGA JPEG (" + String(fb->len) + " bytes). Uploading to " + String(API_HOST) + String(API_PATH) + "...");

  const String boundary = "----WildGuardBenchTestBoundary987654";
  String fields = "";
  fields += buildFormField(boundary, "node_id", NODE_ID);
  fields += buildFormField(boundary, "latitude", String(NODE_LATITUDE, 6));
  fields += buildFormField(boundary, "longitude", String(NODE_LONGITUDE, 6));
  fields += buildFormField(boundary, "confidence_threshold", String(CONFIDENCE_THRESH, 2));
  fields += buildFormField(boundary, "engine", AI_ENGINE);
  fields += buildFormField(boundary, "dry_run", "false"); // Saves photo + alert to Supabase & updates webpage!

  String fileHeader = "--" + boundary + "\r\n" +
                      "Content-Disposition: form-data; name=\"file\"; filename=\"esp32_capture.jpg\"\r\n" +
                      "Content-Type: image/jpeg\r\n\r\n";
  String closing = "\r\n--" + boundary + "--\r\n";
  size_t totalLength = fields.length() + fileHeader.length() + fb->len + closing.length();

  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  Client *client = nullptr;

  if (USE_HTTPS) {
    secureClient.setInsecure();
    secureClient.setTimeout(15);
    if (!secureClient.connect(API_HOST, API_PORT)) {
      esp_camera_fb_return(fb);
      return "ERROR:HTTPS connect failed to " + String(API_HOST);
    }
    client = &secureClient;
  } else {
    plainClient.setTimeout(15);
    if (!plainClient.connect(API_HOST, API_PORT)) {
      esp_camera_fb_return(fb);
      return "ERROR:HTTP connect failed to " + String(API_HOST);
    }
    client = &plainClient;
  }

  client->print(String("POST ") + API_PATH + " HTTP/1.1\r\n");
  client->print(String("Host: ") + API_HOST + "\r\n");
  client->print("User-Agent: WildGuard-ESP32CAM-Test/1.0\r\n");
  client->print("Content-Type: multipart/form-data; boundary=" + boundary + "\r\n");
  client->print("Content-Length: " + String(totalLength) + "\r\n");
  client->print("Connection: close\r\n\r\n");

  client->print(fields);
  client->print(fileHeader);

  const uint8_t *ptr = fb->buf;
  size_t remaining = fb->len;
  while (remaining > 0) {
    size_t chunk = (remaining > 1024) ? 1024 : remaining;
    client->write(ptr, chunk);
    ptr += chunk;
    remaining -= chunk;
  }
  client->print(closing);
  esp_camera_fb_return(fb);

  // Wait for HTTP response
  unsigned long waitStart = millis();
  while (client->connected() && !client->available() && (millis() - waitStart) < 18000UL) {
    delay(20);
  }

  String statusLine = "";
  bool inBody = false;
  String body = "";
  while (client->connected() || client->available()) {
    if (!client->available()) {
      delay(5);
      continue;
    }
    String line = client->readStringUntil('\n');
    if (statusLine.length() == 0) {
      statusLine = line;
      statusLine.trim();
    }
    if (!inBody) {
      if (line == "\r" || line.length() == 0) {
        inBody = true;
      }
    } else {
      body += line;
    }
  }
  client->stop();

  Serial.println("[ESP32-CAM] HTTP Status: " + statusLine);
  Serial.println("[ESP32-CAM] Raw Response: " + body);

  int jsonStart = body.indexOf('{');
  int jsonEnd   = body.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return "ERROR:Non-JSON reply (" + statusLine + ")";
  }

  String cleanJson = body.substring(jsonStart, jsonEnd + 1);
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, cleanJson);
  if (err) {
    return "ERROR:JSON parse error: " + String(err.c_str());
  }

  if (doc["detail"].is<const char *>()) {
    return "ERROR:" + String(doc["detail"].as<const char *>());
  }

  bool isAlert      = doc["alert"] | false;
  int latencyMs     = doc["latency_ms"] | 0;
  bool savedToDb    = doc["saved_to_db"] | false;
  const char *url   = doc["image_url"] | "";

  if (isAlert) {
    const char *species = doc["species"] | "Wildlife";
    float confPct       = (doc["confidence"] | 0.0f) * 100.0f;
    String savedLabel   = savedToDb ? "Saved to Supabase & Webpage Live!" : "Not saved to DB";

    Serial.println("============================================================");
    Serial.printf(" WILDLIFE ALERT: %s (%.1f%%) in %d ms\n", species, confPct, latencyMs);
    Serial.printf(" Supabase/Web : %s\n", savedLabel.c_str());
    if (strlen(url) > 0) Serial.printf(" Photo URL    : %s\n", url);
    Serial.println("============================================================");

    return "ALERT:" + String(species) + "|" + String(confPct, 1) + "%|" +
           String(latencyMs) + "|" + savedLabel + "|" + String(url);
  }

  Serial.printf("[ESP32-CAM] Road Clear (0 wildlife detections in %d ms)\n", latencyMs);
  return "CLEAR|0 wildlife in " + String(latencyMs) + "ms";
}

void setup() {
  pinMode(FLASH_LED_PIN, OUTPUT);
  digitalWrite(FLASH_LED_PIN, LOW);

  Serial.begin(SERIAL_BAUD);
  DevKitSerial.begin(SERIAL_BAUD, SERIAL_8N1, PIN_DEVKIT_RX1, PIN_DEVKIT_TX1);

  delay(400);
  Serial.println();
  Serial.println("============================================================");
  Serial.println(" WildGuard — ESP32-CAM Bench Test Starting");
  Serial.println("============================================================");

  if (!initCamera()) {
    DevKitSerial.println("ERROR:Camera init failed");
    return;
  }
  Serial.println("[ESP32-CAM] Camera initialized (VGA 640x480 JPEG).");
  ensureWiFi();
  sendLogToBoth("ESP32-CAM Ready! Waiting for CAPTURE from DevKit V1 (or type 'c' here).");
}

void loop() {
  // 1. Listen for commands from ESP32 DevKit V1 over Serial1 (GPIO 14/15)
  while (DevKitSerial.available() > 0) {
    char c = static_cast<char>(DevKitSerial.read());
    if (c == '\n') {
      devkitRxBuf.trim();
      if (devkitRxBuf == "CAPTURE") {
        String reply = captureAndSendToBackend();
        DevKitSerial.println(reply);
        DevKitSerial.flush();
      } else if (devkitRxBuf == "PING") {
        DevKitSerial.println("LOG:PONG from ESP32-CAM (Wi-Fi " +
                             String(WiFi.status() == WL_CONNECTED ? "OK" : "DISCONNECTED") + ")");
      }
      devkitRxBuf = "";
    } else if (c != '\r' && devkitRxBuf.length() < 64) {
      devkitRxBuf += c;
    }
  }

  // 2. Also allow typing 'c' directly in ESP32-CAM USB Serial Monitor
  if (Serial.available() > 0) {
    String cmd = Serial.readStringUntil('\n');
    cmd.trim();
    cmd.toLowerCase();
    if (cmd == "c" || cmd == "capture") {
      String reply = captureAndSendToBackend();
      DevKitSerial.println(reply);
      DevKitSerial.flush();
    }
  }

  delay(10);
}
