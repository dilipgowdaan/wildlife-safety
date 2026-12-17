/*
 * ============================================================================
 * WildGuard — Smart Wildlife Road Safety System
 * Firmware: AI-Thinker ESP32-CAM (RHYX M21-45 / GC2145 Sensor) — v3.0
 * ============================================================================
 * Upgrades Preserved + Added in v3.0:
 *  - GalaxyCore RHYX M21-45 (GC2145) compatible RGB565 capture + software
 *    JPEG conversion via frame2jpg() (img_converters.h) — ZERO PIXFORMAT_JPEG.
 *  - Attempts 640x480 VGA @ 16 MHz XCLK first; safely falls back to
 *    320x240 QVGA @ 10 MHz XCLK if sensor/PSRAM requires lower clock.
 *  - Adaptive Live Stream Profiles (FAST QVGA Q50 / BALANCED CIF Q65 /
 *    SHARP VGA Q78), 150 ms frame spacing, 2048-byte TLS writes, and UART
 *    command preemption before capture & before TLS connect.
 *  - Auto upgrades to VGA Q85 for Gemini Vision CAPTURE / RECHECK frames,
 *    with 450 ms AE/AWB settle + optional 80 ms Flash LED pulse, then restores
 *    the active stream profile immediately.
 *  - Full bidirectional 2-second idle sync with backend (/heartbeat, /config,
 *    /stream-frame, /clear, /detect): propagates manual Alert Clears, LED &
 *    Buzzer overrides, and 16x2 Marquee LCD messages over UART0 to DevKit V1.
 *  - Structured "LOG:..." diagnostics forwarded to DevKit Serial Monitor.
 *
 * Wiring (AI-Thinker ESP32-CAM <-> ESP32 DevKit V1):
 *  - ESP32-CAM U0T (GPIO 1) -> DevKit RX2 (GPIO 16)
 *  - ESP32-CAM U0R (GPIO 3) -> DevKit TX2 (GPIO 17)
 *  - Common GND + stable 5V (>= 2A) power supply
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include "esp_camera.h"
#include "img_converters.h"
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
static const uint32_t HEARTBEAT_INTERVAL_MS    = 60000;
static const uint32_t CONFIG_POLL_INTERVAL_MS  = 2000;
static const uint32_t STREAM_FRAME_INTERVAL_MS = 150;
static const uint32_t EXPOSURE_SETTLE_MS       = 450;
static const uint32_t FLASH_PULSE_MS           = 80;
static const uint32_t HTTP_TIMEOUT_MS          = 14000;
static const size_t   TLS_WRITE_CHUNK_BYTES    = 2048;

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
static bool cameraReady         = false;
static bool vgaSupported        = false;
static bool flashEnabled        = false;
static bool liveStreamEnabled   = false;
static String streamProfile     = "BALANCED";
static uint8_t streamJpegQual   = 65;

// Synced corridor + manual hardware override state (mirrored to DevKit V1)
static bool stateInitialized      = false;
static String syncedRoadState     = "SAFE";
static String syncedSpecies       = "NONE";
static int32_t syncedCommandSeq   = 0;

static bool ovrLedEnabled         = false;
static bool ovrGreen              = false;
static bool ovrWhite              = false;
static bool ovrRed                = false;
static bool ovrBuzzer             = false;

static bool ovrLcdEnabled         = false;
static String ovrLcdLine1         = "";
static String ovrLcdLine2         = "";
static uint16_t lcdScrollSpeedMs  = 350;

static uint32_t lastHeartbeatMs   = 0;
static uint32_t lastConfigPollMs  = 0;
static uint32_t lastStreamFrameMs = 0;
static String uartBuffer          = "";

// Forward declarations
void processIncomingUart();

// ---------------------- Structured Log Helper to DevKit ---------------------
void camLog(const String& msg) {
  Serial.println("LOG:" + msg);
  Serial.flush();
}

String sanitizeUartField(const String& input, bool stripColon, size_t maxLen) {
  String out = input;
  out.replace("\r", " ");
  out.replace("\n", " ");
  out.replace("|", "/");
  if (stripColon) {
    out.replace(":", " ");
  }
  if (out.length() > maxLen) {
    out = out.substring(0, maxLen);
  }
  return out;
}

// ---------------------- Stream Profile Helper -------------------------------
void applyStreamProfile(const String& rawProfile) {
  String next = rawProfile;
  next.trim();
  next.toUpperCase();
  if (next != "FAST" && next != "BALANCED" && next != "SHARP") {
    next = "BALANCED";
  }

  streamProfile = next;
  framesize_t targetSize = FRAMESIZE_CIF;

  if (next == "FAST") {
    targetSize = FRAMESIZE_QVGA; // 320x240
    streamJpegQual = 50;
  } else if (next == "SHARP") {
    targetSize = vgaSupported ? FRAMESIZE_VGA : FRAMESIZE_CIF; // 640x480 or 400x296
    streamJpegQual = vgaSupported ? 78 : 70;
  } else {
    targetSize = FRAMESIZE_CIF; // 400x296
    streamJpegQual = 65;
  }

  if (cameraReady) {
    sensor_t* s = esp_camera_sensor_get();
    if (s != nullptr) {
      s->set_framesize(s, targetSize);
    }
  }
}

// ---------------------- Camera Initialization (RHYX M21-45 / GC2145) --------
bool attemptCameraInit(framesize_t maxFrameSize, int xclkHz) {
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
  config.xclk_freq_hz = xclkHz;

  // RHYX M21-45 (GC2145) outputs RGB565 cleanly; convert to JPEG in software via frame2jpg()
  config.pixel_format = PIXFORMAT_RGB565;
  config.frame_size   = maxFrameSize;
  config.grab_mode    = CAMERA_GRAB_LATEST;
  config.jpeg_quality = 12;

  if (psramFound()) {
    config.fb_count    = 2;
    config.fb_location = CAMERA_FB_IN_PSRAM;
  } else {
    config.fb_count    = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
  }

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    char hexErr[16];
    snprintf(hexErr, sizeof(hexErr), "0x%x", (unsigned int)err);
    camLog("Camera init attempt failed (" + String(hexErr) + ") at XCLK " + String(xclkHz / 1000000) + "MHz");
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

bool initCamera() {
  camLog("Initializing RHYX M21-45 / GC2145 (RGB565 -> frame2jpg)...");

  if (psramFound() && attemptCameraInit(FRAMESIZE_VGA, 16000000)) {
    cameraReady = true;
    vgaSupported = true;
    camLog("Camera READY at VGA (640x480, 16 MHz XCLK, PSRAM)");
    applyStreamProfile(streamProfile);
    return true;
  }

  esp_camera_deinit();
  delay(80);

  if (attemptCameraInit(FRAMESIZE_QVGA, 10000000)) {
    cameraReady = true;
    vgaSupported = false;
    camLog("Camera READY at QVGA fallback (320x240, 10 MHz XCLK)");
    applyStreamProfile(streamProfile);
    return true;
  }

  cameraReady = false;
  vgaSupported = false;
  camLog("ERROR: GC2145 camera init failed on both VGA and QVGA!");
  return false;
}

// ---------------------- Wi-Fi Connection Helper -----------------------------
bool ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }

  camLog("Connecting to Wi-Fi: " + String(WIFI_SSID));
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startMs) < 15000) {
    processIncomingUart();
    delay(200);
  }

  if (WiFi.status() == WL_CONNECTED) {
    camLog("Wi-Fi connected! IP=" + WiFi.localIP().toString() + " RSSI=" + String(WiFi.RSSI()) + " dBm");
    return true;
  }
  camLog("ERROR: Wi-Fi connection timed out.");
  return false;
}

// ---------------------- HTTP Response Reader --------------------------------
int readHttpResponse(WiFiClientSecure& client, String& outBody) {
  outBody = "";
  uint32_t startMs = millis();

  while (!client.available() && client.connected()) {
    if (millis() - startMs > HTTP_TIMEOUT_MS) {
      return -1;
    }
    delay(5);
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
      delay(4);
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

// ---------------------- UART0 Sync Directive Emitters -----------------------
void emitSyncStateToDevKit() {
  String cleanSpecies = syncedSpecies.length() > 0
    ? sanitizeUartField(syncedSpecies, true, 24)
    : "NONE";
  Serial.println("SYNC_STATE:" + syncedRoadState + ":" + String(syncedCommandSeq) + ":" + cleanSpecies);
}

void emitOvrLedToDevKit() {
  Serial.println(
    "OVR_LED:" + String(ovrLedEnabled ? 1 : 0) + ":" +
    String(ovrGreen ? 1 : 0) + ":" +
    String(ovrWhite ? 1 : 0) + ":" +
    String(ovrRed ? 1 : 0) + ":" +
    String(ovrBuzzer ? 1 : 0)
  );
}

void emitOvrLcdToDevKit() {
  String l1 = sanitizeUartField(ovrLcdLine1, false, 100);
  String l2 = sanitizeUartField(ovrLcdLine2, false, 100);
  Serial.println(
    "OVR_LCD:" + String(ovrLcdEnabled ? 1 : 0) + ":" +
    String(lcdScrollSpeedMs) + "|" + l1 + "|" + l2
  );
}

void applyRemoteFlagsFromJson(const String& jsonBody, bool forceEmit = false) {
  if (jsonBody.length() < 2) return;
  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, jsonBody) != DeserializationError::Ok) {
    return;
  }

  if (doc.containsKey("flash_enabled")) {
    flashEnabled = doc["flash_enabled"].as<bool>();
  }

  if (doc.containsKey("live_stream")) {
    bool nextStream = doc["live_stream"].as<bool>();
    if (nextStream != liveStreamEnabled) {
      liveStreamEnabled = nextStream;
      camLog(liveStreamEnabled ? "Live stream STARTED (" + streamProfile + ")" : "Live stream STOPPED");
    }
  } else if (doc.containsKey("live_stream_enabled")) {
    bool nextStream = doc["live_stream_enabled"].as<bool>();
    if (nextStream != liveStreamEnabled) {
      liveStreamEnabled = nextStream;
      camLog(liveStreamEnabled ? "Live stream STARTED (" + streamProfile + ")" : "Live stream STOPPED");
    }
  }

  if (doc.containsKey("stream_profile")) {
    String nextProfile = doc["stream_profile"].as<String>();
    nextProfile.trim();
    nextProfile.toUpperCase();
    if (nextProfile.length() > 0 && nextProfile != streamProfile) {
      camLog("Switching stream profile -> " + nextProfile);
      applyStreamProfile(nextProfile);
    }
  }

  // Bidirectional Road State
  String nextRoadState = syncedRoadState;
  if (doc.containsKey("road_state")) {
    nextRoadState = doc["road_state"].as<String>();
    nextRoadState.trim();
    nextRoadState.toUpperCase();
    if (nextRoadState != "SAFE" && nextRoadState != "ALERT" && nextRoadState != "CAUTION") {
      nextRoadState = "SAFE";
    }
  }

  String nextSpecies = syncedSpecies;
  if (doc.containsKey("active_species")) {
    if (doc["active_species"].isNull()) {
      nextSpecies = "NONE";
    } else {
      nextSpecies = doc["active_species"].as<String>();
      nextSpecies.trim();
      if (nextSpecies.length() == 0) nextSpecies = "NONE";
    }
  }

  int32_t nextSeq = syncedCommandSeq;
  if (doc.containsKey("state_command_seq")) {
    nextSeq = doc["state_command_seq"].as<int32_t>();
  }

  bool stateChanged = !stateInitialized ||
    (nextSeq != syncedCommandSeq) ||
    (nextRoadState != syncedRoadState) ||
    (nextSpecies != syncedSpecies);

  syncedRoadState = nextRoadState;
  syncedSpecies = nextSpecies;
  syncedCommandSeq = nextSeq;

  if (stateChanged || forceEmit) {
    emitSyncStateToDevKit();
  }

  // Manual LED / Buzzer Override
  bool nextOvrLed = doc.containsKey("override_enabled") ? doc["override_enabled"].as<bool>() : ovrLedEnabled;
  bool nextG      = doc.containsKey("override_green") ? doc["override_green"].as<bool>() : ovrGreen;
  bool nextW      = doc.containsKey("override_white") ? doc["override_white"].as<bool>() : ovrWhite;
  bool nextR      = doc.containsKey("override_red") ? doc["override_red"].as<bool>() : ovrRed;
  bool nextBuz    = doc.containsKey("override_buzzer") ? doc["override_buzzer"].as<bool>() : ovrBuzzer;

  bool ledOvrChanged = !stateInitialized ||
    (nextOvrLed != ovrLedEnabled) ||
    (nextG != ovrGreen) ||
    (nextW != ovrWhite) ||
    (nextR != ovrRed) ||
    (nextBuz != ovrBuzzer);

  ovrLedEnabled = nextOvrLed;
  ovrGreen = nextG;
  ovrWhite = nextW;
  ovrRed = nextR;
  ovrBuzzer = nextBuz;

  if (ledOvrChanged || forceEmit) {
    emitOvrLedToDevKit();
  }

  // Custom 16x2 LCD Override + Marquee Scroll Speed
  bool nextOvrLcd = doc.containsKey("override_lcd_enabled") ? doc["override_lcd_enabled"].as<bool>() : ovrLcdEnabled;
  String nextL1   = doc.containsKey("override_lcd_line1") ? doc["override_lcd_line1"].as<String>() : ovrLcdLine1;
  String nextL2   = doc.containsKey("override_lcd_line2") ? doc["override_lcd_line2"].as<String>() : ovrLcdLine2;
  uint16_t nextSpd = doc.containsKey("lcd_scroll_speed_ms") ? (uint16_t)constrain(doc["lcd_scroll_speed_ms"].as<int>(), 150, 1000) : lcdScrollSpeedMs;

  bool lcdOvrChanged = !stateInitialized ||
    (nextOvrLcd != ovrLcdEnabled) ||
    (nextL1 != ovrLcdLine1) ||
    (nextL2 != ovrLcdLine2) ||
    (nextSpd != lcdScrollSpeedMs);

  ovrLcdEnabled = nextOvrLcd;
  ovrLcdLine1 = nextL1;
  ovrLcdLine2 = nextL2;
  lcdScrollSpeedMs = nextSpd;

  if (lcdOvrChanged || forceEmit) {
    emitOvrLcdToDevKit();
  }

  stateInitialized = true;
}

// ---------------------- Chunked Write Helper (2048B) ------------------------
bool writeBufferChunked(WiFiClientSecure& client, const uint8_t* data, size_t len) {
  const uint8_t* ptr = data;
  size_t remaining = len;
  while (remaining > 0) {
    size_t chunk = remaining > TLS_WRITE_CHUNK_BYTES ? TLS_WRITE_CHUNK_BYTES : remaining;
    size_t written = client.write(ptr, chunk);
    if (written == 0) {
      return false;
    }
    ptr += written;
    remaining -= written;
  }
  return true;
}

// ---------------------- 60s Fail-Safe Heartbeat -----------------------------
bool sendHeartbeat(bool verbose = false) {
  if (!ensureWifiConnected()) return false;

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    if (verbose) camLog("Heartbeat HTTPS connect failed.");
    return false;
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
    applyRemoteFlagsFromJson(body, verbose);
    if (verbose) {
      camLog("Heartbeat OK (200) · road=" + syncedRoadState + " seq=" + String(syncedCommandSeq));
    }
    return true;
  }
  if (verbose) {
    camLog("Heartbeat failed HTTP " + String(code));
  }
  return false;
}

// ---------------------- 2s Remote Config Sync (Idle) ------------------------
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
  // Preemption check 1: prioritize incoming DevKit CAPTURE/RECHECK/CLEAR_NODE commands
  if (Serial.available() > 0) return;

  if (!cameraReady && !initCamera()) return;
  if (!ensureWifiConnected()) return;

  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb || fb->len == 0) {
    if (fb) esp_camera_fb_return(fb);
    return;
  }

  uint8_t* jpgBuf = nullptr;
  size_t jpgLen = 0;
  bool converted = frame2jpg(fb, streamJpegQual, &jpgBuf, &jpgLen);
  esp_camera_fb_return(fb);

  if (!converted || !jpgBuf || jpgLen == 0) {
    if (jpgBuf) free(jpgBuf);
    return;
  }

  // Preemption check 2: abort stream upload immediately if DevKit sent a PIR CAPTURE command
  if (Serial.available() > 0) {
    free(jpgBuf);
    return;
  }

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    free(jpgBuf);
    return;
  }

  const String boundary = "----WildGuardStreamBoundary";
  String head = "--" + boundary + "\r\n"
                "Content-Disposition: form-data; name=\"file\"; filename=\"stream.jpg\"\r\n"
                "Content-Type: image/jpeg\r\n\r\n";
  String tail = "\r\n--" + boundary + "--\r\n";
  size_t contentLength = head.length() + jpgLen + tail.length();

  client.println("POST /api/nodes/" + String(NODE_ID) + "/stream-frame HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Type: multipart/form-data; boundary=" + boundary);
  client.println("Content-Length: " + String(contentLength));
  client.println("Connection: close");
  client.println();
  client.print(head);
  writeBufferChunked(client, jpgBuf, jpgLen);
  client.print(tail);
  free(jpgBuf);

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code == 200) {
    applyRemoteFlagsFromJson(body);
  }
}

// ---------------------- Two-Frame Stabilized Capture + Detect ---------------
String captureAndDetect(bool isRecheck) {
  camLog(isRecheck ? "Starting RECHECK capture..." : "Starting CAPTURE for AI detection...");

  if (!cameraReady && !initCamera()) {
    camLog("ERROR: Camera unavailable for capture.");
    return "CLEAR";
  }

  if (!ensureWifiConnected()) {
    return "CLEAR";
  }

  // Temporarily boost to VGA resolution for crisp AI detection if supported
  sensor_t* s = esp_camera_sensor_get();
  if (s != nullptr && vgaSupported) {
    s->set_framesize(s, FRAMESIZE_VGA);
  }

  // Step 1: Capture and immediately discard Frame 1 so GC2145 wakes & measures scene
  camera_fb_t* discardFb = esp_camera_fb_get();
  if (discardFb != nullptr) {
    esp_camera_fb_return(discardFb);
  }

  // Step 2: Settle Auto-Exposure & Auto-White-Balance
  delay(EXPOSURE_SETTLE_MS);

  // Step 3: Pulse Flash LED (GPIO 4) for 80 ms ONLY if flash_enabled == true
  if (flashEnabled) {
    digitalWrite(FLASH_LED_PIN, HIGH);
    delay(FLASH_PULSE_MS);
  }

  camera_fb_t* fb = esp_camera_fb_get();
  digitalWrite(FLASH_LED_PIN, LOW);

  // Restore active stream framesize immediately after capture
  applyStreamProfile(streamProfile);

  if (!fb || fb->len == 0) {
    if (fb) esp_camera_fb_return(fb);
    camLog("ERROR: Empty camera framebuffer on capture.");
    return "CLEAR";
  }

  uint8_t* jpgBuf = nullptr;
  size_t jpgLen = 0;
  bool converted = frame2jpg(fb, 85, &jpgBuf, &jpgLen);
  esp_camera_fb_return(fb);

  if (!converted || !jpgBuf || jpgLen == 0) {
    if (jpgBuf) free(jpgBuf);
    camLog("ERROR: frame2jpg conversion failed on AI capture.");
    return "CLEAR";
  }

  camLog("Captured JPEG bytes=" + String(jpgLen) + " -> uploading to /api/detect");

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);
  if (!client.connect(API_HOST, API_PORT)) {
    free(jpgBuf);
    camLog("ERROR: HTTPS connect to /api/detect failed.");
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
  size_t totalLength = fields.length() + jpgLen + tail.length();

  client.println("POST /api/detect HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Type: multipart/form-data; boundary=" + boundary);
  client.println("Content-Length: " + String(totalLength));
  client.println("Connection: close");
  client.println();
  client.print(fields);
  writeBufferChunked(client, jpgBuf, jpgLen);
  client.print(tail);
  free(jpgBuf);

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code != 200 || body.length() < 2) {
    camLog("ERROR: /api/detect returned HTTP " + String(code));
    return "CLEAR";
  }

  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, body) != DeserializationError::Ok) {
    camLog("ERROR: Failed to parse /api/detect JSON.");
    return "CLEAR";
  }

  bool alertTriggered = doc["alert"] | false;
  float confidence    = doc["confidence"] | 0.0f;
  String species      = doc["species"] | "Wildlife";

  if (doc.containsKey("state_command_seq")) {
    syncedCommandSeq = doc["state_command_seq"].as<int32_t>();
  }
  if (doc.containsKey("road_state")) {
    syncedRoadState = doc["road_state"].as<String>();
  }

  if (alertTriggered && confidence >= MIN_CONFIDENCE_FLOAT) {
    species = sanitizeUartField(species, true, 24);
    if (species.length() == 0) species = "Wildlife";
    syncedSpecies = species;
    camLog("DETECTED: " + species + " (" + String((int)(confidence * 100.0f)) + "%)");
    return "ALERT:" + species;
  }

  camLog("DETECT CLEAR (conf=" + String((int)(confidence * 100.0f)) + "%)");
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
    camLog("ERROR: HTTPS connect to /clear failed.");
    return;
  }

  client.println("POST /api/nodes/" + String(NODE_ID) + "/clear HTTP/1.1");
  client.println("Host: " + String(API_HOST));
  client.println("X-Node-Key: " + String(NODE_API_KEY));
  client.println("Content-Length: 0");
  client.println("Connection: close");
  client.println();

  String body;
  int code = readHttpResponse(client, body);
  client.stop();

  if (code == 200) {
    applyRemoteFlagsFromJson(body);
    camLog("Node cleared in DB (200)");
  } else {
    camLog("WARN: /clear HTTP " + String(code));
  }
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
    camLog("PING received -> verifying cloud heartbeat & state sync...");
    if (sendHeartbeat(true)) {
      Serial.println("PONG");
    } else {
      Serial.println("OFFLINE");
    }
  }
}

void processIncomingUart() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      String line = uartBuffer;
      uartBuffer = "";
      handleUartCommand(line);
    } else if (c != '\r' && uartBuffer.length() < 260) {
      uartBuffer += c;
    }
  }
}

void setup() {
  // Prevent brownout resets during Wi-Fi TX bursts
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);

  pinMode(FLASH_LED_PIN, OUTPUT);
  digitalWrite(FLASH_LED_PIN, LOW);

  uartBuffer.reserve(264);

  // UART0 communicates directly with ESP32 DevKit V1 UART2
  Serial.begin(115200);
  delay(250);
  camLog("Booting WildGuard ESP32-CAM v3.0 (GC2145 / RHYX M21-45)...");

  initCamera();
  ensureWifiConnected();

  // Immediate startup heartbeat pulls latest road_state & override settings for DevKit V1
  sendHeartbeat(true);
  lastHeartbeatMs = millis();
  lastConfigPollMs = millis();
  lastStreamFrameMs = millis();
}

void loop() {
  // 1. Always prioritize incoming UART0 commands from DevKit V1
  processIncomingUart();

  uint32_t now = millis();

  // 2. 60-second fail-safe heartbeat (keeps node ONLINE + reports Wi-Fi RSSI)
  if (now - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = now;
    sendHeartbeat(false);
  }

  // 3. On-demand live video streaming (150 ms adaptive spacing) when enabled
  if (liveStreamEnabled) {
    if (now - lastStreamFrameMs >= STREAM_FRAME_INTERVAL_MS) {
      lastStreamFrameMs = now;
      pushLiveStreamFrame();
    }
  } else {
    // 4. Fast 2-second remote config & state sync when idle
    if (now - lastConfigPollMs >= CONFIG_POLL_INTERVAL_MS) {
      lastConfigPollMs = now;
      pollRemoteConfig();
    }
  }

  delay(5);
}
