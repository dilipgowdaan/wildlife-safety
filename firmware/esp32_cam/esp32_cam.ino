/*
 * ============================================================================
 * WildGuard — IoT-Based Smart Wildlife Road Safety System
 * Firmware 2: ESP32-CAM (AI-Thinker Vision & Cloud Upload Node)
 * ============================================================================
 *
 * UART COMMANDS FROM ESP32 DEVKIT V1 (115200 baud):
 *   - "CAPTURE\n"    -> Captures VGA JPEG, POSTs /api/detect (is_recheck=false)
 *                       Replies "ALERT:<Species>\n" or "CLEAR\n"
 *   - "RECHECK\n"    -> Captures VGA JPEG, POSTs /api/detect (is_recheck=true)
 *                       Replies "ALERT:<Species>\n" or "CLEAR\n"
 *   - "CLEAR_NODE\n" -> POSTs /api/nodes/<NODE_ID>/clear to finalize CAUTION -> CLEARED
 *                       Replies "CLEAR\n"
 *
 * BOARD SETTING (Arduino IDE):
 *   - Board: "AI Thinker ESP32-CAM"
 *   - Partition Scheme: "Huge APP (3MB No OTA/1MB SPIFFS)"
 *   - PSRAM: Enabled
 *
 * LIBRARIES REQUIRED (Arduino Library Manager):
 *   - ArduinoJson (v7.x) by Benoit Blanchon
 *
 * WIRING TO ESP32 DEVKIT V1 (Connect AFTER flashing both boards):
 *   - ESP32-CAM U0RXD (GPIO 3)  <--  ESP32 DevKit V1 TX2 (GPIO 17)
 *   - ESP32-CAM U0TXD (GPIO 1)  -->  ESP32 DevKit V1 RX2 (GPIO 16)
 *   - ESP32-CAM GND             ---  ESP32 DevKit V1 GND (Common Ground)
 *   - ESP32-CAM 5V              <--  Dedicated regulated 5V / 2A supply
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include "esp_camera.h"

// ----------------------------------------------------------------------------
// Network & Node Configuration (Update before flashing)
// ----------------------------------------------------------------------------
const char *WIFI_SSID          = "YOUR_WIFI_SSID";
const char *WIFI_PASSWORD      = "YOUR_WIFI_PASSWORD";

// WildGuard backend host (e.g., "your-wildguard-backend.vercel.app" without https://)
const char *API_HOST           = "your-wildguard-backend.vercel.app";
const uint16_t API_PORT        = 443;
const char *API_DETECT_PATH    = "/api/detect";
const bool  USE_HTTPS          = true;

// Roadside Node Metadata (Bannerghatta Corridor NODE-01)
const char *NODE_ID            = "NODE-01";
const float NODE_LATITUDE      = 12.8007f;
const float NODE_LONGITUDE     = 77.5770f;
const float CONFIDENCE_THRESH  = 0.55f;
const float DEFAULT_BATTERY_V  = 12.60f;

constexpr uint32_t UART_BAUD   = 115200;
constexpr uint8_t  FLASH_PIN   = 4;

// ----------------------------------------------------------------------------
// AI-Thinker ESP32-CAM Pinout
// ----------------------------------------------------------------------------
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

String uartBuffer = "";

// ----------------------------------------------------------------------------
// Camera Initialization (VGA 640x480, JPEG Quality 12)
// ----------------------------------------------------------------------------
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
  config.frame_size   = FRAMESIZE_VGA;  // 640x480
  config.jpeg_quality = 12;             // Crisp detail with fast upload size (~25-45 KB)
  config.fb_count     = 1;
  config.grab_mode    = CAMERA_GRAB_LATEST;

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    return false;
  }

  sensor_t *s = esp_camera_sensor_get();
  if (s != nullptr) {
    s->set_brightness(s, 0);
    s->set_contrast(s, 1);
    s->set_saturation(s, 0);
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
    s->set_exposure_ctrl(s, 1);
    s->set_aec2(s, 1);
    s->set_gain_ctrl(s, 1);
  }
  return true;
}

// ----------------------------------------------------------------------------
// Wi-Fi Management
// ----------------------------------------------------------------------------
bool ensureWiFiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startMs) < 12000UL) {
    delay(250);
  }
  return WiFi.status() == WL_CONNECTED;
}

// ----------------------------------------------------------------------------
// Multipart Form-Data Builder Helper
// ----------------------------------------------------------------------------
String buildFormField(const String &boundary, const String &name, const String &value) {
  String part = "--" + boundary + "\r\n";
  part += "Content-Disposition: form-data; name=\"" + name + "\"\r\n\r\n";
  part += value + "\r\n";
  return part;
}

// ----------------------------------------------------------------------------
// Capture VGA JPEG & Upload via Multipart POST to /api/detect
// ----------------------------------------------------------------------------
String captureAndDetect(bool isRecheck) {
  if (!ensureWiFiConnected()) {
    return "CLEAR";
  }

  // Flush stale frame from camera buffer so we capture the latest roadside scene
  camera_fb_t *stale = esp_camera_fb_get();
  if (stale) {
    esp_camera_fb_return(stale);
  }

  // Brief fill flash assist (optional: comment out for IR setups)
  digitalWrite(FLASH_PIN, HIGH);
  delay(80);
  camera_fb_t *fb = esp_camera_fb_get();
  digitalWrite(FLASH_PIN, LOW);

  if (!fb) {
    return "CLEAR";
  }

  const String boundary = "----WildGuardBoundary7MA4YWxkTrZu0gW";
  String fields = "";
  fields += buildFormField(boundary, "node_id", NODE_ID);
  fields += buildFormField(boundary, "latitude", String(NODE_LATITUDE, 6));
  fields += buildFormField(boundary, "longitude", String(NODE_LONGITUDE, 6));
  fields += buildFormField(boundary, "battery_voltage", String(DEFAULT_BATTERY_V, 2));
  fields += buildFormField(boundary, "confidence_threshold", String(CONFIDENCE_THRESH, 2));
  fields += buildFormField(boundary, "dry_run", "false");
  fields += buildFormField(boundary, "is_recheck", isRecheck ? "true" : "false");

  String fileHeader = "--" + boundary + "\r\n";
  fileHeader += "Content-Disposition: form-data; name=\"file\"; filename=\"capture.jpg\"\r\n";
  fileHeader += "Content-Type: image/jpeg\r\n\r\n";

  String closing = "\r\n--" + boundary + "--\r\n";
  size_t totalLength = fields.length() + fileHeader.length() + fb->len + closing.length();

  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  Client *client = nullptr;

  if (USE_HTTPS) {
    // For production TLS pinning, replace setInsecure() with secureClient.setCACert(ROOT_CA_PEM)
    secureClient.setInsecure();
    secureClient.setTimeout(10);
    if (!secureClient.connect(API_HOST, API_PORT)) {
      esp_camera_fb_return(fb);
      return "CLEAR";
    }
    client = &secureClient;
  } else {
    plainClient.setTimeout(10);
    if (!plainClient.connect(API_HOST, API_PORT)) {
      esp_camera_fb_return(fb);
      return "CLEAR";
    }
    client = &plainClient;
  }

  // Send HTTP POST Headers
  client->print(String("POST ") + API_DETECT_PATH + " HTTP/1.1\r\n");
  client->print(String("Host: ") + API_HOST + "\r\n");
  client->print("User-Agent: WildGuard-ESP32CAM/2.0\r\n");
  client->print("Content-Type: multipart/form-data; boundary=" + boundary + "\r\n");
  client->print("Content-Length: " + String(totalLength) + "\r\n");
  client->print("Connection: close\r\n\r\n");

  // Stream multipart body in 1024-byte chunks for heap stability
  client->print(fields);
  client->print(fileHeader);

  const uint8_t *bufPtr = fb->buf;
  size_t remaining = fb->len;
  while (remaining > 0) {
    size_t chunk = (remaining > 1024) ? 1024 : remaining;
    client->write(bufPtr, chunk);
    bufPtr += chunk;
    remaining -= chunk;
  }

  client->print(closing);
  esp_camera_fb_return(fb);

  // Read HTTP response headers & JSON body
  unsigned long responseStart = millis();
  while (client->connected() && !client->available() && (millis() - responseStart) < 10000UL) {
    delay(15);
  }

  bool inBody = false;
  String jsonBody = "";
  while (client->connected() || client->available()) {
    if (!client->available()) {
      delay(5);
      continue;
    }
    String line = client->readStringUntil('\n');
    if (!inBody) {
      if (line == "\r" || line.length() == 0) {
        inBody = true;
      }
    } else {
      jsonBody += line;
    }
  }
  client->stop();

  // Extract JSON object cleanly even if chunked transfer encoding wraps it
  int jsonStart = jsonBody.indexOf('{');
  int jsonEnd   = jsonBody.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return "CLEAR";
  }
  String cleanJson = jsonBody.substring(jsonStart, jsonEnd + 1);

  JsonDocument doc;
  DeserializationError parseErr = deserializeJson(doc, cleanJson);
  if (parseErr) {
    return "CLEAR";
  }

  bool isAlert = doc["alert"] | false;
  if (isAlert) {
    const char *species = doc["species"] | "Wildlife";
    return String("ALERT:") + String(species);
  }

  return "CLEAR";
}

// ----------------------------------------------------------------------------
// Clear CAUTION Alert on Backend Once 60s GO SLOW Buffer Ends
// ----------------------------------------------------------------------------
bool clearNodeOnBackend() {
  if (!ensureWiFiConnected()) {
    return false;
  }

  String clearPath = String("/api/nodes/") + NODE_ID + "/clear";

  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  Client *client = nullptr;

  if (USE_HTTPS) {
    secureClient.setInsecure();
    secureClient.setTimeout(8);
    if (!secureClient.connect(API_HOST, API_PORT)) {
      return false;
    }
    client = &secureClient;
  } else {
    plainClient.setTimeout(8);
    if (!plainClient.connect(API_HOST, API_PORT)) {
      return false;
    }
    client = &plainClient;
  }

  client->print("POST " + clearPath + " HTTP/1.1\r\n");
  client->print(String("Host: ") + API_HOST + "\r\n");
  client->print("User-Agent: WildGuard-ESP32CAM/2.0\r\n");
  client->print("Content-Length: 0\r\n");
  client->print("Connection: close\r\n\r\n");

  unsigned long startMs = millis();
  while (client->connected() && !client->available() && (millis() - startMs) < 6000UL) {
    delay(15);
  }
  while (client->available()) {
    client->read();
  }
  client->stop();
  return true;
}

// ----------------------------------------------------------------------------
// Setup & UART Command Listener Loop
// ----------------------------------------------------------------------------
void setup() {
  pinMode(FLASH_PIN, OUTPUT);
  digitalWrite(FLASH_PIN, LOW);

  // UART0 communicates directly with ESP32 DevKit V1 Serial2
  Serial.begin(UART_BAUD);
  delay(200);

  initCamera();
  ensureWiFiConnected();
}

void loop() {
  while (Serial.available() > 0) {
    char c = static_cast<char>(Serial.read());
    if (c == '\n') {
      uartBuffer.trim();

      if (uartBuffer == "CAPTURE") {
        String reply = captureAndDetect(false);
        Serial.print(reply);
        Serial.print("\n");
        Serial.flush();
      } else if (uartBuffer == "RECHECK") {
        String reply = captureAndDetect(true);
        Serial.print(reply);
        Serial.print("\n");
        Serial.flush();
      } else if (uartBuffer == "CLEAR_NODE") {
        clearNodeOnBackend();
        Serial.print("CLEAR\n");
        Serial.flush();
      }

      uartBuffer = "";
    } else if (c != '\r') {
      if (uartBuffer.length() < 64) {
        uartBuffer += c;
      }
    }
  }

  // Keep Wi-Fi healthy in background when idle
  if (WiFi.status() != WL_CONNECTED) {
    static unsigned long lastReconnectAttempt = 0;
    if (millis() - lastReconnectAttempt > 15000UL) {
      lastReconnectAttempt = millis();
      WiFi.reconnect();
    }
  }

  delay(10);
}
