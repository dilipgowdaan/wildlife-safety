/*
 * ============================================================================
 * WildGuard — Smart Wildlife Road Safety System
 * Firmware: AI-Thinker ESP32-CAM (OV2640) — Production Node v2.0
 * ============================================================================
 * Features:
 *  - 2.4 GHz Wi-Fi -> HTTPS (port 443) to wildlife-safety.vercel.app
 *  - Hardware Device Auth via X-Node-Key header
 *  - Two-Frame Exposure Stabilization on CAPTURE / RECHECK:
 *      Frame 1 captured & immediately discarded -> 500 ms AE/AWB settle ->
 *      Frame 2 captured (pulsing GPIO 4 Flash LED 80 ms ONLY if flash_enabled)
 *  - Strict >= 0.75 (75%) confidence_threshold on /api/detect
 *  - 60-second fail-safe heartbeat (POST /api/heartbeat with Wi-Fi RSSI)
 *  - 5-second idle remote config sync (GET /api/nodes/NODE-01/config)
 *  - On-demand VGA live stream (~750 ms -> POST /api/nodes/NODE-01/stream-frame)
 *    ONLY when live_stream_enabled == true
 *  - CLEAR_NODE command -> POST /api/nodes/NODE-01/clear -> replies "CLEAR\n"
 *
 * UART0 Protocol (115200 baud, connected to ESP32 DevKit V1 UART2):
 *  - Receives: "CAPTURE\n", "RECHECK\n", "CLEAR_NODE\n"
 *  - Replies:  "ALERT:<Species>\n" or "CLEAR\n"
 *
 * Wiring (AI-Thinker ESP32-CAM <-> ESP32 DevKit V1):
 *  - ESP32-CAM U0T (GPIO 1) -> DevKit RX2 (GPIO 16)
 *  - ESP32-CAM U0R (GPIO 3) -> DevKit TX2 (GPIO 17)
 *  - Common GND + stable 5V (>= 2A) power supply
 *
 * Arduino IDE Board Settings:
 *  - Board: "AI Thinker ESP32-CAM"
 *  - Partition Scheme: "Huge APP (3MB No OTA/1MB SPIFFS)"
 *  - Dependencies: ArduinoJson (v6 or v7)
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include "esp_camera.h"
#include "soc/soc.h"
#include "soc/rtc_cntl_reg.h"

// ---------------------- Wi-Fi & Cloud Configuration -------------------------
static const char* WIFI_SSID            = "Airtel_Dilip";
static const char* WIFI_PASS            = "Danny@1404";

static const char* API_HOST             = "wildlife-safety.vercel.app";
static const uint16_t API_PORT          = 443;
static const char* NODE_API_KEY         = "wg-node-secret-2026";
static const char* NODE_ID              = "NODE-01";
static const char* NODE_LATITUDE        = "12.8007";
static const char* NODE_LONGITUDE       = "77.5770";
static const char* NODE_BATTERY_V       = "12.60";
static const char* CONFIDENCE_THRESHOLD = "0.75";
static const float MIN_CONFIDENCE_FLOAT = 0.75f;

// ---------------------- Timing Intervals (ms) -------------------------------
static const uint32_t HEARTBEAT_INTERVAL_MS   = 60000;
static const uint32_t CONFIG_POLL_INTERVAL_MS = 5000;
static const uint32_t STREAM_FRAME_INTERVAL_MS = 750;
static const uint32_t EXPOSURE_SETTLE_MS      = 500;
static const uint32_t FLASH_PULSE_MS          = 80;
static const uint32_t HTTP_TIMEOUT_MS         = 14000;

// ---------------------- AI-Thinker ESP32-CAM Pins ---------------------------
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

#define FLASH_LED_PIN      4

// ---------------------- Runtime State ---------------------------------------
static bool flashEnabled = false;
static bool liveStreamEnabled = false;

static uint32_t lastHeartbeatMs = 0;
static uint32_t lastConfigPollMs = 0;
static uint32_t lastStreamFrameMs = 0;
static String uartBuffer = "";

// ---------------------- Camera Initialization -------------------------------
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
  config.grab_mode    = CAMERA_GRAB_LATEST;

  if (psramFound()) {
    config.frame_size   = FRAMESIZE_VGA; // 640x480
    config.jpeg_quality = 12;
    config.fb_count     = 2;
    config.fb_location  = CAMERA_FB_IN_PSRAM;
  } else {
    config.frame_size   = FRAMESIZE_VGA;
    config.jpeg_quality = 16;
    config.fb_count     = 1;
    config.fb_location  = CAMERA_FB_IN_DRAM;
  }

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s != nullptr) {
    s->set_exposure_ctrl(s, 1);
    s->set_aec2(s, 1);
    s->set_gain_ctrl(s, 1);
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
  }
  return true;
}

// ---------------------- Wi-Fi Connection Helper -----------------------------
bool ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startMs) < 15000) {
    delay(250);
  }
  return WiFi.status() == WL_CONNECTED;
}

// ---------------------- HTTP Response Reader --------------------------------
int readHttpResponse(WiFiClientSecure& client, String& outBody) {
  outBody = "";
  uint32_t startMs = millis();

  while (!client.available() && client.connected()) {
    if (millis() - startMs > HTTP_TIMEOUT_MS) {
      return -1;
    }
    delay(10);
  }

  String statusLine = client.readStringUntil('\n');
  statusLine.trim();
  int statusCode = -1;
  int firstSpace = statusLine.indexOf(' ');
  if (firstSpace > 0) {
    int secondSpace = statusLine.indexOf(' ', firstSpace + 1);
    String codeStr = (secondSpace > firstSpace)
      ? statusLine.substring(firstSpace + 1, secondSpace)
      : statusLine.substring(firstSpace + 1);
    statusCode = codeStr.toInt();
  }

  bool isChunked = false;
  while (client.connected()) {
    String headerLine = client.readStringUntil('\n');
    if (headerLine == "\r" || headerLine.length() == 0) {
      break;
    }
    String lower = headerLine;
    lower.toLowerCase();
    if (lower.indexOf("transfer-encoding: chunked") >= 0) {
      isChunked = true;
    }
    if (millis() - startMs > HTTP_TIMEOUT_MS) {
      break;
    }
  }

  String rawBody = "";
  while ((client.connected() || client.available()) && (millis() - startMs) < HTTP_TIMEOUT_MS) {
    while (client.available()) {
      rawBody += (char)client.read();
    }
    if (!client.available()) {
      delay(5);
    }
  }

  if (isChunked) {
    int pos = 0;
    while (pos < (int)rawBody.length()) {
      int crlf = rawBody.indexOf("\r\n", pos);
      if (crlf < 0) break;
      String hexLen = rawBody.substring(pos, crlf);
      hexLen.trim();
      long chunkLen = strtol(hexLen.c_str(), nullptr, 16);
      if (chunkLen <= 0) break;
      int dataStart = crlf + 2;
      if (dataStart + chunkLen <= (int)rawBody.length()) {
        outBody += rawBody.substring(dataStart, dataStart + chunkLen);
      }
      pos = dataStart + chunkLen + 2;
    }
  } else {
    outBody = rawBody;
  }

  outBody.trim();
  return statusCode;
}

void applyRemoteFlagsFromJson(const String& jsonBody) {
  if (jsonBody.length() < 2) return;
  DynamicJsonDocument doc(1024);
  if (deserializeJson(doc, jsonBody) != DeserializationError::Ok) {
    return;
  }
  if (doc.containsKey("flash_enabled")) {
    flashEnabled = doc["flash_enabled"].as<bool>();
  }
  if (doc.containsKey("live_stream")) {
    liveStreamEnabled = doc["live_stream"].as<bool>();
  } else if (doc.containsKey("live_stream_enabled")) {
    liveStreamEnabled = doc["live_stream_enabled"].as<bool>();
  }
}

// ---------------------- 60s Fail-Safe Heartbeat -----------------------------
void sendHeartbeat() {
  if (!ensureWifiConnected()) return;

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    return;
  }

  int rssi = WiFi.RSSI();
  String payload = "{\"node_id\":\"" + String(NODE_ID) + "\",\"wifi_rssi\":" + String(rssi) + "}";

  client.println("POST /api/heartbeat HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Type: application/json");
  client.println("Content-Length: " + String(payload.length()));
  client.println("Connection: close");
  client.println();
  client.print(payload);

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code == 200) {
    applyRemoteFlagsFromJson(body);
  }
}

// ---------------------- 5s Remote Config Sync (Idle) ------------------------
void pollRemoteConfig() {
  if (!ensureWifiConnected()) return;

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    return;
  }

  client.println("GET /api/nodes/" + String(NODE_ID) + "/config HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Connection: close");
  client.println();

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code == 200) {
    applyRemoteFlagsFromJson(body);
  }
}

// ---------------------- On-Demand Live Stream Frame Push --------------------
void pushLiveStreamFrame() {
  if (!ensureWifiConnected()) return;

  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb || fb->len == 0) {
    if (fb) esp_camera_fb_return(fb);
    return;
  }

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    esp_camera_fb_return(fb);
    return;
  }

  const String boundary = "----WildGuardStreamBoundary";
  String head = "--" + boundary + "\r\n"
                "Content-Disposition: form-data; name=\"file\"; filename=\"stream.jpg\"\r\n"
                "Content-Type: image/jpeg\r\n\r\n";
  String tail = "\r\n--" + boundary + "--\r\n";
  size_t contentLength = head.length() + fb->len + tail.length();

  client.println("POST /api/nodes/" + String(NODE_ID) + "/stream-frame HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Type: multipart/form-data; boundary=" + boundary);
  client.println("Content-Length: " + String(contentLength));
  client.println("Connection: close");
  client.println();
  client.print(head);

  const uint8_t* ptr = fb->buf;
  size_t remaining = fb->len;
  while (remaining > 0) {
    size_t chunk = remaining > 1024 ? 1024 : remaining;
    size_t written = client.write(ptr, chunk);
    if (written == 0) break;
    ptr += written;
    remaining -= written;
  }
  client.print(tail);
  esp_camera_fb_return(fb);

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code == 200) {
    applyRemoteFlagsFromJson(body);
  }
}

// ---------------------- Two-Frame Stabilized Capture + Detect ---------------
String captureAndDetect(bool isRecheck) {
  if (!ensureWifiConnected()) {
    return "CLEAR";
  }

  // Step 1: Capture and immediately discard Frame 1 so OV2640 wakes & measures scene
  camera_fb_t* discardFb = esp_camera_fb_get();
  if (discardFb != nullptr) {
    esp_camera_fb_return(discardFb);
  }

  // Step 2: Wait 500 ms for OV2640 Auto-Exposure & Auto-White-Balance to stabilize
  delay(EXPOSURE_SETTLE_MS);

  // Step 3: Pulse Flash LED (GPIO 4) for 80 ms ONLY if flash_enabled == true
  if (flashEnabled) {
    digitalWrite(FLASH_LED_PIN, HIGH);
    delay(FLASH_PULSE_MS);
  }

  camera_fb_t* fb = esp_camera_fb_get();
  digitalWrite(FLASH_LED_PIN, LOW);

  if (!fb || fb->len == 0) {
    if (fb) esp_camera_fb_return(fb);
    return "CLEAR";
  }

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    esp_camera_fb_return(fb);
    return "CLEAR";
  }

  const String boundary = "----WildGuardDetectBoundary";
  String fields = "";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"node_id\"\r\n\r\n" + String(NODE_ID) + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"latitude\"\r\n\r\n" + String(NODE_LATITUDE) + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"longitude\"\r\n\r\n" + String(NODE_LONGITUDE) + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"battery_voltage\"\r\n\r\n" + String(NODE_BATTERY_V) + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"confidence_threshold\"\r\n\r\n" + String(CONFIDENCE_THRESHOLD) + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"is_recheck\"\r\n\r\n" + String(isRecheck ? "true" : "false") + "\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"dry_run\"\r\n\r\nfalse\r\n";
  fields += "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"capture.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n";

  String tail = "\r\n--" + boundary + "--\r\n";
  size_t totalLength = fields.length() + fb->len + tail.length();

  client.println("POST /api/detect HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Type: multipart/form-data; boundary=" + boundary);
  client.println("Content-Length: " + String(totalLength));
  client.println("Connection: close");
  client.println();
  client.print(fields);

  const uint8_t* ptr = fb->buf;
  size_t remaining = fb->len;
  while (remaining > 0) {
    size_t chunk = remaining > 1024 ? 1024 : remaining;
    size_t written = client.write(ptr, chunk);
    if (written == 0) break;
    ptr += written;
    remaining -= written;
  }
  client.print(tail);
  esp_camera_fb_return(fb);

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code != 200 || body.length() < 2) {
    return "CLEAR";
  }

  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, body) != DeserializationError::Ok) {
    return "CLEAR";
  }

  bool alertTriggered = doc["alert"] | false;
  float confidence    = doc["confidence"] | 0.0f;
  String species      = doc["species"] | "Wildlife";

  if (alertTriggered && confidence >= MIN_CONFIDENCE_FLOAT) {
    species.replace("\r", "");
    species.replace("\n", "");
    if (species.length() == 0) species = "Wildlife";
    return "ALERT:" + species;
  }

  return "CLEAR";
}

// ---------------------- Clear Node Caution State ----------------------------
void sendClearNode() {
  if (!ensureWifiConnected()) {
    return;
  }

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    return;
  }

  client.println("POST /api/nodes/" + String(NODE_ID) + "/clear HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Length: 0");
  client.println("Connection: close");
  client.println();

  String body;
  readHttpResponse(client, body);
  client.stop();
}

// ---------------------- UART0 Command Handler -------------------------------
void handleUartCommand(const String& rawCmd) {
  String cmd = rawCmd;
  cmd.trim();
  cmd.toUpperCase();
  if (cmd.length() == 0) return;

  if (cmd == "CAPTURE") {
    String reply = captureAndDetect(false);
    Serial.println(reply);
    lastHeartbeatMs = millis();
  } else if (cmd == "RECHECK") {
    String reply = captureAndDetect(true);
    Serial.println(reply);
    lastHeartbeatMs = millis();
  } else if (cmd == "CLEAR_NODE") {
    sendClearNode();
    Serial.println("CLEAR");
    lastHeartbeatMs = millis();
  } else if (cmd == "PING") {
    Serial.println("PONG");
  }
}

void setup() {
  // Prevent brownout resets during Wi-Fi TX bursts
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);

  pinMode(FLASH_LED_PIN, OUTPUT);
  digitalWrite(FLASH_LED_PIN, LOW);

  // UART0 communicates directly with ESP32 DevKit V1 UART2
  Serial.begin(115200);
  delay(200);

  initCamera();
  ensureWifiConnected();

  // Send immediate startup heartbeat so dashboard marks NODE-01 ONLINE right away
  sendHeartbeat();
  lastHeartbeatMs = millis();
  lastConfigPollMs = millis();
}

void loop() {
  // 1. Always prioritize incoming UART0 commands from DevKit V1
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      String line = uartBuffer;
      uartBuffer = "";
      handleUartCommand(line);
    } else if (c != '\r' && uartBuffer.length() < 64) {
      uartBuffer += c;
    }
  }

  uint32_t now = millis();

  // 2. 60-second fail-safe heartbeat (keeps node ONLINE + reports Wi-Fi RSSI)
  if (now - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = now;
    sendHeartbeat();
  }

  // 3. On-demand live video streaming (~750 ms) ONLY when enabled from Web Dashboard
  if (liveStreamEnabled) {
    if (now - lastStreamFrameMs >= STREAM_FRAME_INTERVAL_MS) {
      lastStreamFrameMs = now;
      pushLiveStreamFrame();
    }
  } else {
    // 4. Poll remote settings every 5 seconds when idle
    if (now - lastConfigPollMs >= CONFIG_POLL_INTERVAL_MS) {
      lastConfigPollMs = now;
      pollRemoteConfig();
    }
  }

  delay(10);
}
