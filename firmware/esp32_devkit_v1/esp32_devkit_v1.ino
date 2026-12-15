/*
 * ============================================================================
 * WildGuard — Smart Wildlife Road Safety System
 * Firmware: DOIT ESP32 DEVKIT V1 (Roadside Controller) — Production Node v2.0
 * ============================================================================
 * Features:
 *  - PIR-Only Motion Sensing on GPIO 13 (NO Ultrasonic HC-SR04 hardware/logic)
 *  - Manual Demo Trigger via built-in BOOT button on GPIO 0
 *  - 16x2 I2C LCD Display (0x27, SDA GPIO 21, SCL GPIO 22) with padded 16-char
 *    lines for every state + fail-safe Camera UART timeout warning
 *  - Non-blocking 4-State Roadside Lifecycle:
 *      SAFE -> SCANNING -> ACTIVE_ALERT (20s RECHECK loop) ->
 *      CAUTION_SLOW (60s countdown + CLEAR_NODE) -> SAFE
 *  - UART2 communication with AI-Thinker ESP32-CAM (RX2=GPIO 16, TX2=GPIO 17)
 *
 * Pin Map (DOIT ESP32 DEVKIT V1):
 *  - PIR Sensor OUT  -> GPIO 13
 *  - BOOT Demo Btn   -> GPIO 0  (built-in button, active LOW)
 *  - Green LED       -> GPIO 25 (with 220 Ohm resistor)
 *  - White LED       -> GPIO 33 (with 220 Ohm resistor)
 *  - Red LED         -> GPIO 32 (with 220 Ohm resistor)
 *  - Active Buzzer   -> GPIO 19
 *  - I2C LCD SDA     -> GPIO 21
 *  - I2C LCD SCL     -> GPIO 22
 *  - UART2 RX2       -> GPIO 16 (connect to ESP32-CAM U0T / GPIO 1)
 *  - UART2 TX2       -> GPIO 17 (connect to ESP32-CAM U0R / GPIO 3)
 *
 * Required Library:
 *  - LiquidCrystal_I2C (by Frank de Brabander)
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
static const uint8_t LCD_I2C_ADDR   = 0x27;

static const uint8_t PIN_CAM_RX2    = 16;
static const uint8_t PIN_CAM_TX2    = 17;

// ---------------------- Lifecycle Timing (ms) -------------------------------
static const uint32_t PIR_DEBOUNCE_MS       = 2500;
static const uint32_t CAM_UART_TIMEOUT_MS   = 15000;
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

LiquidCrystal_I2C lcd(LCD_I2C_ADDR, 16, 2);

static SystemState currentState = STATE_SAFE;
static bool waitingForRecheck   = false;
static String activeSpecies     = "Wildlife";

static uint32_t stateEnteredMs      = 0;
static uint32_t scanStartedMs       = 0;
static uint32_t lastRecheckMs       = 0;
static uint32_t cautionStartedMs    = 0;
static uint32_t lastPirTriggerMs    = 0;
static uint32_t lastBlinkMs         = 0;
static uint32_t lastBootPressMs     = 0;
static int lastRenderedCautionSec   = -1;
static bool blinkPhase              = false;

static String camRxBuffer    = "";
static String lastLcdLine1   = "";
static String lastLcdLine2   = "";

// ---------------------- 16x2 I2C LCD Helpers --------------------------------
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

void lcdShow(const String& line1, const String& line2) {
  String l1 = pad16(line1);
  String l2 = pad16(line2);
  if (l1 == lastLcdLine1 && l2 == lastLcdLine2) {
    return;
  }
  lastLcdLine1 = l1;
  lastLcdLine2 = l2;
  lcd.setCursor(0, 0);
  lcd.print(l1);
  lcd.setCursor(0, 1);
  lcd.print(l2);
}

String formatSpeciesStopLine(const String& species) {
  // Format "<Species> - STOP!" neatly within 16 LCD characters
  String candidate = species + " - STOP!";
  if (candidate.length() <= 16) {
    return candidate;
  }
  String compact = species.substring(0, 9) + "-STOP!";
  return pad16(compact);
}

void setOutputs(bool greenOn, bool whiteOn, bool redOn, bool buzzerOn) {
  digitalWrite(PIN_LED_GREEN, greenOn ? HIGH : LOW);
  digitalWrite(PIN_LED_WHITE, whiteOn ? HIGH : LOW);
  digitalWrite(PIN_LED_RED, redOn ? HIGH : LOW);
  digitalWrite(PIN_BUZZER, buzzerOn ? HIGH : LOW);
}

// ---------------------- State Transitions -----------------------------------
void enterSafeState() {
  currentState = STATE_SAFE;
  waitingForRecheck = false;
  stateEnteredMs = millis();
  setOutputs(true, false, false, false);
  // Line 1: "WILDGUARD NODE01" (16 chars), Line 2: "STATUS: ROAD SAFE" fitted to 16 columns
  lcdShow("WILDGUARD NODE01", "STATUS:ROAD SAFE");
  Serial.println("[STATE] SAFE — Road clear");
}

void enterScanningState(bool isRecheck) {
  currentState = STATE_SCANNING;
  waitingForRecheck = isRecheck;
  scanStartedMs = millis();
  stateEnteredMs = scanStartedMs;
  camRxBuffer = "";

  // Drain stale bytes from UART2 before issuing command
  while (Serial2.available() > 0) {
    Serial2.read();
  }

  setOutputs(false, true, isRecheck, false);
  lcdShow("MOTION DETECTED!", "AI SCANNING...");

  if (isRecheck) {
    Serial2.println("RECHECK");
    Serial.println("[UART2 -> CAM] RECHECK");
  } else {
    Serial2.println("CAPTURE");
    Serial.println("[UART2 -> CAM] CAPTURE");
  }
}

void enterActiveAlertState(const String& species) {
  currentState = STATE_ACTIVE_ALERT;
  activeSpecies = species.length() > 0 ? species : "Wildlife";
  stateEnteredMs = millis();
  lastRecheckMs = stateEnteredMs;
  blinkPhase = true;
  setOutputs(false, false, true, true);
  lcdShow("! WILDLIFE ALERT", formatSpeciesStopLine(activeSpecies));
  Serial.println("[STATE] ACTIVE_ALERT — Species: " + activeSpecies);
}

void enterCautionSlowState() {
  currentState = STATE_CAUTION_SLOW;
  cautionStartedMs = millis();
  stateEnteredMs = cautionStartedMs;
  lastRenderedCautionSec = -1;
  setOutputs(false, true, false, false);
  lcdShow("CAUTION: GO SLOW", "CLEAR IN 60s");
  Serial.println("[STATE] CAUTION_SLOW — 60s driver caution buffer");
}

void enterCamOfflineState() {
  currentState = STATE_CAM_OFFLINE;
  waitingForRecheck = false;
  stateEnteredMs = millis();
  blinkPhase = true;
  setOutputs(false, true, true, false);
  lcdShow("NODE CAM OFFLINE", "DRIVE WITH CARE");
  Serial.println("[STATE] CAM_OFFLINE — ESP32-CAM UART timeout (>15s)");
}

// ---------------------- Trigger Check (PIR GPIO 13 + BOOT GPIO 0) -----------
bool isMotionOrDemoTriggered() {
  uint32_t now = millis();

  // Manual demo trigger via onboard BOOT button (active LOW)
  if (digitalRead(PIN_BOOT_BTN) == LOW && (now - lastBootPressMs) >= 1200) {
    lastBootPressMs = now;
    Serial.println("[TRIGGER] Manual BOOT button pressed");
    return true;
  }

  // PIR-only motion sensing on GPIO 13
  if (digitalRead(PIN_PIR_SENSOR) == HIGH && (now - lastPirTriggerMs) >= PIR_DEBOUNCE_MS) {
    lastPirTriggerMs = now;
    Serial.println("[TRIGGER] PIR motion detected on GPIO 13");
    return true;
  }

  return false;
}

// ---------------------- Process Camera UART2 Replies ------------------------
void handleCameraReply(const String& rawLine) {
  String line = rawLine;
  line.trim();
  if (line.length() == 0) return;

  Serial.println("[CAM -> UART2] " + line);

  if (line.startsWith("ALERT:")) {
    String species = line.substring(6);
    species.trim();
    enterActiveAlertState(species);
    return;
  }

  if (line == "CLEAR") {
    if (currentState == STATE_SCANNING) {
      if (waitingForRecheck) {
        // Animal was present during ACTIVE_ALERT and has now left the frame -> 60s GO SLOW
        enterCautionSlowState();
      } else {
        enterSafeState();
      }
    } else if (currentState == STATE_CAM_OFFLINE) {
      enterSafeState();
    }
  }
}

void pollCameraUart() {
  while (Serial2.available() > 0) {
    char c = (char)Serial2.read();
    if (c == '\n') {
      String reply = camRxBuffer;
      camRxBuffer = "";
      handleCameraReply(reply);
    } else if (c != '\r' && camRxBuffer.length() < 96) {
      camRxBuffer += c;
    }
  }
}

void setup() {
  Serial.begin(115200);
  Serial2.begin(115200, SERIAL_8N1, PIN_CAM_RX2, PIN_CAM_TX2);

  pinMode(PIN_PIR_SENSOR, INPUT);
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);

  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_WHITE, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  lcd.init();
  lcd.backlight();
  lcd.clear();

  enterSafeState();
  Serial.println("WildGuard ESP32 DevKit V1 Controller Ready (PIR-Only + I2C LCD).");
}

void loop() {
  pollCameraUart();

  uint32_t now = millis();

  switch (currentState) {
    case STATE_SAFE: {
      if (isMotionOrDemoTriggered()) {
        enterScanningState(false);
      }
      break;
    }

    case STATE_SCANNING: {
      // Blink White LED while waiting for Gemini Vision response
      if (now - lastBlinkMs >= 250) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, waitingForRecheck, false);
      }

      // Fail-safe UART timeout: never revert silently to SAFE if camera stopped replying
      if (now - scanStartedMs >= CAM_UART_TIMEOUT_MS) {
        enterCamOfflineState();
      }
      break;
    }

    case STATE_ACTIVE_ALERT: {
      // Flash Red LED + pulse buzzer every 400 ms to warn drivers
      if (now - lastBlinkMs >= 400) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, false, blinkPhase, blinkPhase);
      }

      // Every 20 seconds, ask ESP32-CAM to RECHECK whether wildlife is still on road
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
        Serial.println("[UART2 -> CAM] CLEAR_NODE");
        enterSafeState();
        break;
      }

      // Update LCD countdown once per second ("CLEAR IN 59s" ... "CLEAR IN 01s")
      int remSec = (int)((CAUTION_DURATION_MS - elapsed + 999) / 1000);
      if (remSec != lastRenderedCautionSec) {
        lastRenderedCautionSec = remSec;
        char line2Buf[17];
        snprintf(line2Buf, sizeof(line2Buf), "CLEAR IN %02ds", remSec);
        lcdShow("CAUTION: GO SLOW", String(line2Buf));
      }

      // Slow caution pulse on White LED (buzzer silent)
      if (now - lastBlinkMs >= 650) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, false, false);
      }

      // If new PIR motion occurs during cooldown, verify road immediately
      if (isMotionOrDemoTriggered()) {
        enterScanningState(true);
      }
      break;
    }

    case STATE_CAM_OFFLINE: {
      // Fail-safe alternating White + Red caution flash (never shows Green SAFE)
      if (now - lastBlinkMs >= 500) {
        lastBlinkMs = now;
        blinkPhase = !blinkPhase;
        setOutputs(false, blinkPhase, !blinkPhase, false);
      }

      // Allow manual re-check or periodic retry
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
