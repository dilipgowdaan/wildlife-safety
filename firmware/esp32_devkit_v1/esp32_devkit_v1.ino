/*
 * ============================================================================
 * WildGuard — Smart Wildlife Road Safety System
 * Firmware: DOIT ESP32 DEVKIT V1 (Roadside Controller) — v3.0
 * ============================================================================
 * Upgrades Preserved + Added in v3.0:
 *  - PIR-Only Motion Sensing on GPIO 13 using INPUT_PULLDOWN (3000 ms debounce)
 *    to prevent phantom triggers when unplugged (NO HC-SR04 Ultrasonic sensor).
 *  - Single-attempt I2C LCD auto-detector (0x27 / 0x3F) in setup(): skips
 *    subsequent I2C calls cleanly if no LCD is connected (zero NACK spam).
 *  - Plain driver-friendly 16x2 LCD messages with non-blocking millis()
 *    horizontal marquee scrolling ("   ***   " separator) for lines > 16 chars
 *    and remote Custom LCD Message overrides from Web Dashboard.
 *  - Bidirectional Cloud State Sync ("SYNC_STATE:<state>:<seq>:<species>"):
 *    manually clearing an alert on Web/Mobile immediately turns off the
 *    physical Red LED & Buzzer and returns the node to ROAD IS CLEAR.
 *  - Remote Manual LED & Buzzer Override ("OVR_LED:<en>:<g>:<w>:<r>:<buz>"):
 *    admin can test/force LEDs & buzzer remotely while PIR capture stays active.
 *  - Forwards "LOG:..." messages from ESP32-CAM as "[CAM] ..." to Serial Monitor.
 *
 * Pin Map (DOIT ESP32 DEVKIT V1):
 *  - PIR Sensor OUT  -> GPIO 13 (INPUT_PULLDOWN)
 *  - BOOT Demo Btn   -> GPIO 0  (built-in button, active LOW)
 *  - Green LED       -> GPIO 25 (with 220 Ohm resistor)
 *  - White LED       -> GPIO 33 (with 220 Ohm resistor)
 *  - Red LED         -> GPIO 32 (with 220 Ohm resistor)
 *  - Active Buzzer   -> GPIO 19
 *  - I2C LCD SDA     -> GPIO 21
 *  - I2C LCD SCL     -> GPIO 22
 *  - UART2 RX2       -> GPIO 16 (connect to ESP32-CAM U0T / GPIO 1)
 *  - UART2 TX2       -> GPIO 17 (connect to ESP32-CAM U0R / GPIO 3)
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>

// ---------------------- Pin Definitions -------------------------------------
static const uint8_t PIN_PIR_SENSOR = 13;
static const uint8_t PIN_BOOT_BTN   = 0;

static const uint8_t PIN_LED_GREEN  = 25;
static const uint8_t PIN_LED_WHITE  = 33;
static const uint8_t PIN_LED_RED    = 32;
static const uint8_t PIN_BUZZER     = 19;

static const uint8_t PIN_I2C_SDA    = 21;
static const uint8_t PIN_I2C_SCL    = 22;

static const uint8_t PIN_CAM_RX2    = 16;
static const uint8_t PIN_CAM_TX2    = 17;

// ---------------------- Lifecycle Timing (ms) -------------------------------
static const uint32_t PIR_DEBOUNCE_MS       = 3000;
static const uint32_t CAM_UART_TIMEOUT_MS   = 25000;
static const uint32_t RECHECK_INTERVAL_MS   = 20000;
static const uint32_t CAUTION_DURATION_MS   = 60000;
static const uint32_t OFFLINE_RETRY_MS      = 20000;

// ---------------------- System State Machine --------------------------------
enum SystemState {
  STATE_SAFE = 0,
  STATE_SCANNING,
  STATE_ACTIVE_ALERT,
  STATE_CAUTION_SLOW,
  STATE_CAM_OFFLINE
};

static LiquidCrystal_I2C* lcd = nullptr;
static bool lcdAvailable      = false;

static SystemState currentState = STATE_SAFE;
static bool waitingForRecheck   = false;
static String activeSpecies     = "Wildlife";

// Bidirectional sync & override state
static int32_t lastSyncedSeq    = -1;
static bool ovrLedEnabled       = false;
static bool ovrGreen            = false;
static bool ovrWhite            = false;
static bool ovrRed              = false;
static bool ovrBuzzer           = false;

static bool autoGreen           = true;
static bool autoWhite           = false;
static bool autoRed             = false;
static bool autoBuzzer          = false;

static bool ovrLcdEnabled       = false;
static String ovrLcdLine1       = "";
static String ovrLcdLine2       = "";
static uint32_t lcdScrollSpeedMs = 350;

static String autoLcdLine1      = "ROAD IS CLEAR";
static String autoLcdLine2      = "SAFE TO GO";
static String prevDesiredL1     = "";
static String prevDesiredL2     = "";
static uint16_t scrollOffset1   = 0;
static uint16_t scrollOffset2   = 0;
static uint32_t lastLcdScrollMs = 0;
static String lastRenderedLcd1  = "";
static String lastRenderedLcd2  = "";

static uint32_t stateEnteredMs      = 0;
static uint32_t scanStartedMs       = 0;
static uint32_t lastRecheckMs       = 0;
static uint32_t cautionStartedMs    = 0;
static uint32_t lastPirTriggerMs    = 0;
static uint32_t lastBlinkMs         = 0;
static uint32_t lastBootPressMs     = 0;
static int lastRenderedCautionSec   = -1;
static bool blinkPhase              = false;

static String camRxBuffer           = "";

// ---------------------- I2C LCD Auto-Detection ------------------------------
uint8_t detectLcdAddress() {
  const uint8_t candidates[2] = { 0x27, 0x3F };
  for (uint8_t i = 0; i < 2; i++) {
    Wire.beginTransmission(candidates[i]);
    if (Wire.endTransmission() == 0) {
      return candidates[i];
    }
  }
  return 0;
}

// ---------------------- 16x2 Marquee LCD Helpers ----------------------------
String pad16(const String& text) {
  String out = text;
  if (out.length() > 16) {
    out = out.substring(0, 16);
  }
  while (out.length() < 16) {
    out += ' ';
  }
  return out;
}

String buildMarqueeWindow(const String& text, uint16_t offset) {
  if (text.length() <= 16) {
    return pad16(text);
  }
  String track = text + "   ***   ";
  size_t trackLen = track.length();
  size_t start = offset % trackLen;
  String win = "";
  win.reserve(16);
  for (size_t i = 0; i < 16; i++) {
    win += track[(start + i) % trackLen];
  }
  return win;
}

void writeLcdIfChanged(const String& win1, const String& win2) {
  if (!lcdAvailable || lcd == nullptr) return;
  if (win1 == lastRenderedLcd1 && win2 == lastRenderedLcd2) return;
  lastRenderedLcd1 = win1;
  lastRenderedLcd2 = win2;
  lcd->setCursor(0, 0);
  lcd->print(win1);
  lcd->setCursor(0, 1);
  lcd->print(win2);
}

void lcdSetAutoText(const String& line1, const String& line2) {
  autoLcdLine1 = line1;
  autoLcdLine2 = line2;
}

void renderLcdMarqueeTick() {
  if (!lcdAvailable || lcd == nullptr) return;

  const String& desired1 = ovrLcdEnabled ? (ovrLcdLine1.length() > 0 ? ovrLcdLine1 : String(" ")) : autoLcdLine1;
  const String& desired2 = ovrLcdEnabled ? (ovrLcdLine2.length() > 0 ? ovrLcdLine2 : String(" ")) : autoLcdLine2;

  bool textChanged = false;
  if (desired1 != prevDesiredL1) {
    prevDesiredL1 = desired1;
    scrollOffset1 = 0;
    textChanged = true;
  }
  if (desired2 != prevDesiredL2) {
    prevDesiredL2 = desired2;
    scrollOffset2 = 0;
    textChanged = true;
  }

  uint32_t now = millis();
  bool needsScroll = (desired1.length() > 16) || (desired2.length() > 16);

  if (!textChanged && needsScroll && (now - lastLcdScrollMs) >= lcdScrollSpeedMs) {
    lastLcdScrollMs = now;
    if (desired1.length() > 16) scrollOffset1++;
    if (desired2.length() > 16) scrollOffset2++;
    textChanged = true;
  } else if (textChanged) {
    lastLcdScrollMs = now;
  }

  if (textChanged) {
    String win1 = buildMarqueeWindow(desired1, scrollOffset1);
    String win2 = buildMarqueeWindow(desired2, scrollOffset2);
    writeLcdIfChanged(win1, win2);
  }
}

String formatSpeciesStopLine(const String& species) {
  String candidate = species + " - STOP!";
  if (candidate.length() <= 16) {
    return candidate;
  }
  return candidate; // Long species strings now marquee-scroll smoothly across 16 columns
}

// ---------------------- Hardware Output Layer (Respects OVR_LED) ------------
void applyOutputs() {
  bool g   = ovrLedEnabled ? ovrGreen  : autoGreen;
  bool w   = ovrLedEnabled ? ovrWhite  : autoWhite;
  bool r   = ovrLedEnabled ? ovrRed    : autoRed;
  bool buz = ovrLedEnabled ? ovrBuzzer : autoBuzzer;

  digitalWrite(PIN_LED_GREEN, g ? HIGH : LOW);
  digitalWrite(PIN_LED_WHITE, w ? HIGH : LOW);
  digitalWrite(PIN_LED_RED,   r ? HIGH : LOW);
  digitalWrite(PIN_BUZZER,    buz ? HIGH : LOW);
}

void setOutputs(bool greenOn, bool whiteOn, bool redOn, bool buzzerOn) {
  autoGreen  = greenOn;
  autoWhite  = whiteOn;
  autoRed    = redOn;
  autoBuzzer = buzzerOn;
  applyOutputs();
}

// ---------------------- State Transitions -----------------------------------
void enterSafeState() {
  currentState = STATE_SAFE;
  waitingForRecheck = false;
  stateEnteredMs = millis();
  setOutputs(true, false, false, false);
  lcdSetAutoText("ROAD IS CLEAR", "SAFE TO GO");
  Serial.println("[DEVKIT] STATE -> SAFE (ROAD IS CLEAR / SAFE TO GO)");
}

void enterScanningState(bool isRecheck) {
  currentState = STATE_SCANNING;
  waitingForRecheck = isRecheck;
  scanStartedMs = millis();
  stateEnteredMs = scanStartedMs;
  camRxBuffer = "";

  while (Serial2.available() > 0) {
    Serial2.read();
  }

  setOutputs(false, true, isRecheck, false);
  lcdSetAutoText("MOTION DETECTED", "CHECKING ROAD...");

  if (isRecheck) {
    Serial2.println("RECHECK");
    Serial.println("[DEVKIT -> CAM] RECHECK");
  } else {
    Serial2.println("CAPTURE");
    Serial.println("[DEVKIT -> CAM] CAPTURE");
  }
}

void enterActiveAlertState(const String& species) {
  currentState = STATE_ACTIVE_ALERT;
  activeSpecies = species.length() > 0 ? species : "Wildlife";
  stateEnteredMs = millis();
  lastRecheckMs = stateEnteredMs;
  blinkPhase = true;
  setOutputs(false, false, true, true);
  lcdSetAutoText("ANIMAL AHEAD!", formatSpeciesStopLine(activeSpecies));
  Serial.println("[DEVKIT] STATE -> ACTIVE_ALERT (" + activeSpecies + ")");
}

void enterCautionSlowState() {
  currentState = STATE_CAUTION_SLOW;
  cautionStartedMs = millis();
  stateEnteredMs = cautionStartedMs;
  lastRenderedCautionSec = -1;
  setOutputs(false, true, false, false);
  lcdSetAutoText("ANIMAL WAS SEEN", "GO SLOW (60s)");
  Serial.println("[DEVKIT] STATE -> CAUTION_SLOW (GO SLOW 60s)");
}

void enterCamOfflineState() {
  currentState = STATE_CAM_OFFLINE;
  waitingForRecheck = false;
  stateEnteredMs = millis();
  blinkPhase = true;
  setOutputs(false, true, true, false);
  lcdSetAutoText("CAMERA OFFLINE", "DRIVE WITH CARE");
  Serial.println("[DEVKIT] STATE -> CAM_OFFLINE (>25s UART timeout)");
}

// ---------------------- Trigger Check (PIR GPIO 13 + BOOT GPIO 0) -----------
bool isMotionOrDemoTriggered() {
  uint32_t now = millis();

  if (digitalRead(PIN_BOOT_BTN) == LOW && (now - lastBootPressMs) >= 1200) {
    lastBootPressMs = now;
    Serial.println("[DEVKIT] Trigger: Manual BOOT button");
    return true;
  }

  if (digitalRead(PIN_PIR_SENSOR) == HIGH && (now - lastPirTriggerMs) >= PIR_DEBOUNCE_MS) {
    lastPirTriggerMs = now;
    Serial.println("[DEVKIT] Trigger: PIR motion on GPIO 13");
    return true;
  }

  return false;
}

// ---------------------- Bidirectional Sync Handlers -------------------------
void handleSyncStateDirective(const String& payload) {
  // Format: "<road_state>:<seq>:<species>"
  int c1 = payload.indexOf(':');
  int c2 = (c1 >= 0) ? payload.indexOf(':', c1 + 1) : -1;
  if (c1 < 0 || c2 < 0) return;

  String roadState = payload.substring(0, c1);
  roadState.trim();
  roadState.toUpperCase();

  int32_t seq = payload.substring(c1 + 1, c2).toInt();
  String species = payload.substring(c2 + 1);
  species.trim();
  if (species == "NONE" || species.length() == 0) {
    species = "Wildlife";
  }

  if (lastSyncedSeq < 0) {
    lastSyncedSeq = seq;
    // On first sync: if DB already has an open alert/caution and DevKit just booted, mirror it;
    // if DB is SAFE and DevKit is SAFE, stay SAFE.
    if (roadState == "ALERT" && currentState == STATE_SAFE) {
      enterActiveAlertState(species);
    } else if (roadState == "CAUTION" && currentState == STATE_SAFE) {
      enterCautionSlowState();
    }
    return;
  }

  if (seq == lastSyncedSeq) {
    return;
  }
  lastSyncedSeq = seq;

  if (roadState == "SAFE") {
    if (currentState != STATE_SAFE) {
      Serial.println("[DEVKIT] Cloud SYNC_STATE -> SAFE (Alert cleared remotely, resetting LED & Buzzer)");
      enterSafeState();
    }
  } else if (roadState == "CAUTION") {
    if (currentState != STATE_CAUTION_SLOW) {
      Serial.println("[DEVKIT] Cloud SYNC_STATE -> CAUTION");
      enterCautionSlowState();
    }
  } else if (roadState == "ALERT") {
    if (currentState != STATE_ACTIVE_ALERT && currentState != STATE_SCANNING) {
      Serial.println("[DEVKIT] Cloud SYNC_STATE -> ALERT (" + species + ")");
      enterActiveAlertState(species);
    }
  }
}

void handleOvrLedDirective(const String& payload) {
  // Format: "<en>:<g>:<w>:<r>:<buz>"
  int vals[5] = { 0, 0, 0, 0, 0 };
  int start = 0;
  for (int i = 0; i < 5; i++) {
    int colon = payload.indexOf(':', start);
    String token = (colon >= 0) ? payload.substring(start, colon) : payload.substring(start);
    vals[i] = token.toInt();
    if (colon < 0) break;
    start = colon + 1;
  }

  ovrLedEnabled = (vals[0] == 1);
  ovrGreen      = (vals[1] == 1);
  ovrWhite      = (vals[2] == 1);
  ovrRed        = (vals[3] == 1);
  ovrBuzzer     = (vals[4] == 1);

  applyOutputs();
  Serial.println(
    ovrLedEnabled
      ? "[DEVKIT] OVR_LED ACTIVE (G=" + String(ovrGreen) + " W=" + String(ovrWhite) +
        " R=" + String(ovrRed) + " BUZ=" + String(ovrBuzzer) + ")"
      : "[DEVKIT] OVR_LED OFF -> Automatic LEDs restored"
  );
}

void handleOvrLcdDirective(const String& payload) {
  // Format: "<en>:<speed_ms>|<line1>|<line2>"
  int p1 = payload.indexOf('|');
  int p2 = (p1 >= 0) ? payload.indexOf('|', p1 + 1) : -1;
  if (p1 < 0 || p2 < 0) return;

  String header = payload.substring(0, p1);
  int c = header.indexOf(':');
  if (c < 0) return;

  ovrLcdEnabled = (header.substring(0, c).toInt() == 1);
  int parsedSpeed = header.substring(c + 1).toInt();
  lcdScrollSpeedMs = (uint32_t)constrain(parsedSpeed, 150, 1000);

  ovrLcdLine1 = payload.substring(p1 + 1, p2);
  ovrLcdLine2 = payload.substring(p2 + 1);

  Serial.println(
    ovrLcdEnabled
      ? "[DEVKIT] OVR_LCD ACTIVE (" + String(lcdScrollSpeedMs) + "ms): \"" + ovrLcdLine1 + "\" / \"" + ovrLcdLine2 + "\""
      : "[DEVKIT] OVR_LCD OFF -> Automatic LCD status restored"
  );
}

// ---------------------- Process Camera UART2 Replies ------------------------
void handleCameraReply(const String& rawLine) {
  String line = rawLine;
  line.trim();
  if (line.length() == 0) return;

  // Forward ESP32-CAM diagnostic logs directly to DevKit USB Serial Monitor
  if (line.startsWith("LOG:")) {
    Serial.println("[CAM] " + line.substring(4));
    return;
  }

  if (line.startsWith("SYNC_STATE:")) {
    handleSyncStateDirective(line.substring(11));
    return;
  }

  if (line.startsWith("OVR_LED:")) {
    handleOvrLedDirective(line.substring(8));
    return;
  }

  if (line.startsWith("OVR_LCD:")) {
    handleOvrLcdDirective(line.substring(8));
    return;
  }

  Serial.println("[CAM -> DEVKIT] " + line);

  if (line.startsWith("ALERT:")) {
    String species = line.substring(6);
    species.trim();
    enterActiveAlertState(species);
    return;
  }

  if (line == "CLEAR") {
    if (currentState == STATE_SCANNING) {
      if (waitingForRecheck) {
        enterCautionSlowState();
      } else {
        enterSafeState();
      }
    } else if (currentState == STATE_CAM_OFFLINE) {
      enterSafeState();
    }
    return;
  }

  if (line == "PONG") {
    if (currentState == STATE_CAM_OFFLINE) {
      enterSafeState();
    }
    return;
  }

  if (line == "OFFLINE") {
    Serial.println("[DEVKIT] ESP32-CAM reported cloud OFFLINE during PING.");
  }
}

void pollCameraUart() {
  while (Serial2.available() > 0) {
    char c = (char)Serial2.read();
    if (c == '\n') {
      String reply = camRxBuffer;
      camRxBuffer = "";
      handleCameraReply(reply);
    } else if (c != '\r' && camRxBuffer.length() < 280) {
      camRxBuffer += c;
    }
  }
}

void setup() {
  Serial.begin(115200);
  Serial2.begin(115200, SERIAL_8N1, PIN_CAM_RX2, PIN_CAM_TX2);
  camRxBuffer.reserve(284);

  // Use INPUT_PULLDOWN on PIR GPIO 13 so unplugged wire never phantom-triggers
  pinMode(PIN_PIR_SENSOR, INPUT_PULLDOWN);
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);

  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_WHITE, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  uint8_t lcdAddr = detectLcdAddress();
  if (lcdAddr != 0) {
    lcdAvailable = true;
    lcd = new LiquidCrystal_I2C(lcdAddr, 16, 2);
    lcd->init();
    lcd->backlight();
    lcd->clear();
    Serial.println("[DEVKIT] 16x2 I2C LCD detected at 0x" + String(lcdAddr, HEX));
  } else {
    lcdAvailable = false;
    Serial.println("[DEVKIT] No I2C LCD detected (checked 0x27/0x3F) — skipping LCD calls cleanly.");
  }

  enterSafeState();
  renderLcdMarqueeTick();

  Serial.println("WildGuard ESP32 DevKit V1 Controller v3.0 Ready (PIR-Only + Bidirectional Sync + Marquee LCD).");
  Serial2.println("PING");
}

void loop() {
  pollCameraUart();
  renderLcdMarqueeTick();

  uint32_t now = millis();

  switch (currentState) {
    case STATE_SAFE: {
      if (isMotionOrDemoTriggered()) {
        enterScanningState(false);
      }
      break;
    }

    case STATE_SCANNING: {
      if (now - lastBlinkMs >= 250) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, waitingForRecheck, false);
      }

      if (now - scanStartedMs >= CAM_UART_TIMEOUT_MS) {
        enterCamOfflineState();
      }
      break;
    }

    case STATE_ACTIVE_ALERT: {
      if (now - lastBlinkMs >= 400) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, false, blinkPhase, blinkPhase);
      }

      if (now - lastRecheckMs >= RECHECK_INTERVAL_MS) {
        lastRecheckMs = now;
        enterScanningState(true);
      }
      break;
    }

    case STATE_CAUTION_SLOW: {
      uint32_t elapsed = now - cautionStartedMs;
      if (elapsed >= CAUTION_DURATION_MS) {
        Serial2.println("CLEAR_NODE");
        Serial.println("[DEVKIT -> CAM] CLEAR_NODE");
        enterSafeState();
        break;
      }

      int remSec = (int)((CAUTION_DURATION_MS - elapsed + 999) / 1000);
      if (remSec != lastRenderedCautionSec) {
        lastRenderedCautionSec = remSec;
        char line2Buf[24];
        snprintf(line2Buf, sizeof(line2Buf), "GO SLOW (%02ds)", remSec);
        lcdSetAutoText("ANIMAL WAS SEEN", String(line2Buf));
      }

      if (now - lastBlinkMs >= 650) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, false, false);
      }

      if (isMotionOrDemoTriggered()) {
        enterScanningState(true);
      }
      break;
    }

    case STATE_CAM_OFFLINE: {
      if (now - lastBlinkMs >= 500) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, !blinkPhase, false);
      }

      if (isMotionOrDemoTriggered()) {
        enterScanningState(false);
      } else if (now - stateEnteredMs >= OFFLINE_RETRY_MS) {
        stateEnteredMs = now;
        Serial2.println("PING");
      }
      break;
    }
  }

  delay(10);
}
