/*
 * ============================================================================
 * WildGuard — IoT-Based Smart Wildlife Road Safety System
 * Firmware 1: ESP32 DevKit V1 (Non-Blocking 4-State Sensor & Alert Controller)
 * ============================================================================
 *
 * STATE MACHINE:
 *   1. SAFE         -> Green LED ON, LCD "System Ready / Road Safe".
 *                      Monitors PIR + HC-SR04 AND-gate (or Manual Demo Button).
 *   2. SCANNING     -> White LED ON, LCD "Motion Detected / Scanning...".
 *                      Sends "CAPTURE\n" to ESP32-CAM over Serial2.
 *   3. ACTIVE_ALERT -> Red LED flashing + intermittent Buzzer ON,
 *                      LCD "WILDLIFE ALERT! / <Species>".
 *                      Every 20s sends "RECHECK\n" to ESP32-CAM:
 *                        - "ALERT:<Species>" -> stay in ACTIVE_ALERT, reset 20s timer
 *                        - "CLEAR"           -> Buzzer/Red OFF -> CAUTION_SLOW
 *   4. CAUTION_SLOW -> White LED blinking (500ms), Buzzer OFF,
 *                      LCD "GO SLOW! / Clear in XXs" (60s countdown).
 *                        - PIR + Ultrasonic re-trigger -> jump back to SCANNING
 *                        - Timer hits 0 -> send "CLEAR_NODE\n" -> SAFE
 *
 * LIBRARIES REQUIRED (Arduino Library Manager):
 *   - LiquidCrystal I2C by Frank de Brabander (or Marco Schwartz)
 *
 * ============================================================================
 * GPIO PINOUT TABLE (ESP32 DevKit V1 — 30/38 Pin)
 * ============================================================================
 * | Component             | Signal      | ESP32 GPIO | Power / Notes                              |
 * |-----------------------|-------------|------------|--------------------------------------------|
 * | PIR Sensor (HC-SR501) | OUT         | GPIO 13    | VCC -> 5V (VIN), GND -> GND                |
 * | Ultrasonic (HC-SR04)  | TRIG        | GPIO 14    | VCC -> 5V (VIN), GND -> GND                |
 * | Ultrasonic (HC-SR04)  | ECHO        | GPIO 27    | **USE 5V->3.3V VOLTAGE DIVIDER!**          |
 * |                       |             |            | ECHO -> 1kΩ -> GPIO 27 -> 2kΩ -> GND       |
 * | Manual Demo Button    | SIG         | GPIO 26    | Other leg -> GND (internal INPUT_PULLUP)   |
 * | 16x2 I2C LCD (0x27)   | SDA / SCL   | GPIO 21/22 | VCC -> 5V (VIN), GND -> GND                |
 * | Green LED (Idle/Safe) | Anode (+)   | GPIO 25    | Via 220Ω resistor; Cathode -> GND          |
 * | White LED (Scan/Slow) | Anode (+)   | GPIO 33    | Via 220Ω resistor; Cathode -> GND          |
 * | Red LED (Alert)       | Anode (+)   | GPIO 32    | Via 220Ω resistor; Cathode -> GND          |
 * | Active Buzzer (3.3V)  | Positive(+) | GPIO 19    | Negative (-) -> GND (or NPN transistor)    |
 * | ESP32-CAM UART Link   | RX2 / TX2   | GPIO 16/17 | GPIO 16 -> CAM U0TXD, GPIO 17 -> CAM U0RXD |
 * | Common Ground         | GND         | GND        | MUST connect DevKit GND to ESP32-CAM GND   |
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>

// ----------------------------------------------------------------------------
// Pin Definitions
// ----------------------------------------------------------------------------
constexpr uint8_t PIN_PIR          = 13;
constexpr uint8_t PIN_TRIG         = 14;
constexpr uint8_t PIN_ECHO         = 27;  // Through 1kΩ / 2kΩ voltage divider!
constexpr uint8_t PIN_DEMO_BUTTON  = 26;  // Active LOW (INPUT_PULLUP)

constexpr uint8_t PIN_LED_GREEN    = 25;  // System Idle / Road Safe
constexpr uint8_t PIN_LED_WHITE    = 33;  // Scanning (solid) / GO SLOW Caution (500ms blink)
constexpr uint8_t PIN_LED_RED      = 32;  // Wildlife Confirmed / Road Alert (flashing)
constexpr uint8_t PIN_BUZZER       = 19;  // Active Buzzer (intermittent in ACTIVE_ALERT only)

constexpr uint8_t PIN_CAM_RX2      = 16;  // Connects to ESP32-CAM U0TXD (GPIO 1)
constexpr uint8_t PIN_CAM_TX2      = 17;  // Connects to ESP32-CAM U0RXD (GPIO 3)

constexpr uint8_t LCD_I2C_ADDR     = 0x27;
constexpr uint8_t LCD_COLS         = 16;
constexpr uint8_t LCD_ROWS         = 2;

// ----------------------------------------------------------------------------
// Timing & Threshold Constants
// ----------------------------------------------------------------------------
constexpr float         ULTRASONIC_THRESHOLD_CM = 200.0f;
constexpr unsigned long SENSOR_POLL_MS          = 120UL;
constexpr unsigned long POST_CLEAR_COOLDOWN_MS  = 4000UL;   // Brief sensor settle after clear scan
constexpr unsigned long CAM_RESPONSE_TIMEOUT_MS = 12000UL;  // 12s max wait for ESP32-CAM reply
constexpr unsigned long RECHECK_INTERVAL_MS     = 20000UL;  // 20s visual re-verification loop
constexpr unsigned long CAUTION_DURATION_MS     = 60000UL;  // 60s "GO SLOW" caution buffer
constexpr unsigned long CAUTION_BLINK_MS        = 500UL;    // 500ms White LED blink in CAUTION_SLOW
constexpr unsigned long ALERT_CYCLE_MS          = 600UL;    // Red LED + Buzzer cadence (180ms ON / 420ms OFF)
constexpr unsigned long ALERT_PULSE_ON_MS       = 180UL;
constexpr unsigned long BUTTON_DEBOUNCE_MS      = 60UL;
constexpr uint32_t      UART_BAUD               = 115200;

enum SystemState : uint8_t {
  STATE_SAFE = 0,
  STATE_SCANNING,
  STATE_ACTIVE_ALERT,
  STATE_CAUTION_SLOW
};

LiquidCrystal_I2C lcd(LCD_I2C_ADDR, LCD_COLS, LCD_ROWS);

// ----------------------------------------------------------------------------
// Non-Blocking State Machine Variables
// ----------------------------------------------------------------------------
SystemState   currentState          = STATE_SAFE;
String        activeSpecies         = "Wildlife";

// UART non-blocking receive buffer
String        camRxBuffer           = "";
bool          awaitingCamReply      = false;
unsigned long camRequestSentMs      = 0;

// Active alert & recheck timers
unsigned long alertEnteredMs        = 0;
unsigned long lastRecheckMs         = 0;

// Caution countdown & blink timers
unsigned long cautionStartMs        = 0;
unsigned long lastCautionBlinkMs    = 0;
bool          cautionLedOn          = false;
int           lastDisplayedSec      = -1;

// Sensor polling & button debounce
unsigned long lastSensorPollMs      = 0;
unsigned long safeCooldownUntilMs   = 0;
bool          btnLastRaw            = HIGH;
bool          btnStableState        = HIGH;
unsigned long btnLastDebounceMs     = 0;

// ----------------------------------------------------------------------------
// Hardware Helpers
// ----------------------------------------------------------------------------
void setLeds(bool greenOn, bool whiteOn, bool redOn) {
  digitalWrite(PIN_LED_GREEN, greenOn ? HIGH : LOW);
  digitalWrite(PIN_LED_WHITE, whiteOn ? HIGH : LOW);
  digitalWrite(PIN_LED_RED,   redOn   ? HIGH : LOW);
}

String padLcdLine(const String &text) {
  String out = text;
  if (out.length() > LCD_COLS) {
    out = out.substring(0, LCD_COLS);
  }
  while (out.length() < LCD_COLS) {
    out += ' ';
  }
  return out;
}

void displayLcd(const String &line1, const String &line2) {
  lcd.setCursor(0, 0);
  lcd.print(padLcdLine(line1));
  lcd.setCursor(0, 1);
  lcd.print(padLcdLine(line2));
}

void flushCamUart() {
  while (Serial2.available() > 0) {
    Serial2.read();
  }
  camRxBuffer = "";
}

void sendCamCommand(const char *cmd, bool expectReply) {
  flushCamUart();
  Serial2.print(cmd);
  Serial2.print("\n");
  Serial2.flush();
  Serial.printf("[UART->CAM] Sent: %s\n", cmd);

  awaitingCamReply = expectReply;
  camRequestSentMs = millis();
}

bool readCamReplyLine(String &outLine) {
  while (Serial2.available() > 0) {
    char c = static_cast<char>(Serial2.read());
    if (c == '\n') {
      camRxBuffer.trim();
      if (camRxBuffer.length() > 0) {
        outLine = camRxBuffer;
        camRxBuffer = "";
        return true;
      }
      camRxBuffer = "";
    } else if (c != '\r') {
      if (camRxBuffer.length() < 96) {
        camRxBuffer += c;
      }
    }
  }
  return false;
}

float measureDistanceCm() {
  // Median of 3 ultrasonic pulses to reject spurious reflections
  float readings[3];
  for (int i = 0; i < 3; i++) {
    digitalWrite(PIN_TRIG, LOW);
    delayMicroseconds(3);
    digitalWrite(PIN_TRIG, HIGH);
    delayMicroseconds(10);
    digitalWrite(PIN_TRIG, LOW);

    unsigned long durationUs = pulseIn(PIN_ECHO, HIGH, 20000UL);
    readings[i] = (durationUs == 0) ? 999.0f : (durationUs * 0.0343f) * 0.5f;
    delay(6);
  }

  if (readings[0] > readings[1]) std::swap(readings[0], readings[1]);
  if (readings[1] > readings[2]) std::swap(readings[1], readings[2]);
  if (readings[0] > readings[1]) std::swap(readings[0], readings[1]);
  return readings[1];
}

// Non-blocking falling-edge detector for Manual Demo Button
bool pollDemoButtonPressed() {
  bool raw = digitalRead(PIN_DEMO_BUTTON);
  if (raw != btnLastRaw) {
    btnLastDebounceMs = millis();
    btnLastRaw = raw;
  }
  if ((millis() - btnLastDebounceMs) >= BUTTON_DEBOUNCE_MS) {
    if (raw != btnStableState) {
      btnStableState = raw;
      if (btnStableState == LOW) {
        return true;
      }
    }
  }
  return false;
}

// Non-blocking PIR + HC-SR04 AND-gate check
bool checkPirUltrasonicTrigger() {
  unsigned long now = millis();
  if ((now - lastSensorPollMs) < SENSOR_POLL_MS) {
    return false;
  }
  lastSensorPollMs = now;

  if (digitalRead(PIN_PIR) != HIGH) {
    return false;
  }

  float distanceCm = measureDistanceCm();
  Serial.printf("[SENSOR] PIR=HIGH | Ultrasonic=%.1f cm\n", distanceCm);
  return (distanceCm > 2.0f && distanceCm < ULTRASONIC_THRESHOLD_CM);
}

// ----------------------------------------------------------------------------
// State Transitions
// ----------------------------------------------------------------------------
void enterSafeState(bool applyBriefCooldown) {
  currentState = STATE_SAFE;
  awaitingCamReply = false;
  digitalWrite(PIN_BUZZER, LOW);
  setLeds(true, false, false);
  displayLcd("System Ready", "Road Safe");
  safeCooldownUntilMs = applyBriefCooldown ? (millis() + POST_CLEAR_COOLDOWN_MS) : 0;
  Serial.println("[STATE] -> SAFE (Road Safe)");
}

void enterScanningState(const char *triggerSource) {
  currentState = STATE_SCANNING;
  digitalWrite(PIN_BUZZER, LOW);
  setLeds(false, true, false);
  displayLcd("Motion Detected", "Scanning...");
  Serial.printf("[STATE] -> SCANNING (source: %s)\n", triggerSource);
  sendCamCommand("CAPTURE", true);
}

void enterActiveAlertState(const String &species) {
  activeSpecies = species;
  activeSpecies.trim();
  if (activeSpecies.length() == 0) {
    activeSpecies = "Wildlife";
  }

  currentState = STATE_ACTIVE_ALERT;
  awaitingCamReply = false;
  alertEnteredMs = millis();
  lastRecheckMs = millis();

  displayLcd("WILDLIFE ALERT!", activeSpecies);
  Serial.printf("[STATE] -> ACTIVE_ALERT (%s). Re-checking every 20s.\n", activeSpecies.c_str());
}

void enterCautionSlowState() {
  currentState = STATE_CAUTION_SLOW;
  awaitingCamReply = false;
  digitalWrite(PIN_BUZZER, LOW);

  cautionStartMs = millis();
  lastCautionBlinkMs = millis();
  cautionLedOn = true;
  lastDisplayedSec = -1;

  setLeds(false, true, false);
  displayLcd("GO SLOW!", "Clear in 60s");
  Serial.println("[STATE] -> CAUTION_SLOW (60s GO SLOW cooldown)");
}

// ----------------------------------------------------------------------------
// Setup & Non-Blocking Main Loop
// ----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  Serial2.begin(UART_BAUD, SERIAL_8N1, PIN_CAM_RX2, PIN_CAM_TX2);

  pinMode(PIN_PIR, INPUT);
  pinMode(PIN_TRIG, OUTPUT);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_DEMO_BUTTON, INPUT_PULLUP);

  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_WHITE, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);

  digitalWrite(PIN_TRIG, LOW);
  digitalWrite(PIN_BUZZER, LOW);

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();

  displayLcd("WildGuard Edge", "Initializing...");
  setLeds(true, true, true);
  delay(500);

  enterSafeState(false);
  Serial.println("[BOOT] WildGuard ESP32 DevKit V1 4-State Controller ready.");
}

void loop() {
  unsigned long now = millis();
  bool demoPressed = pollDemoButtonPressed();

  switch (currentState) {
    // ------------------------------------------------------------------------
    // 1. SAFE: Green LED ON, monitor PIR + Ultrasonic AND-gate or Demo Button
    // ------------------------------------------------------------------------
    case STATE_SAFE: {
      if (demoPressed) {
        enterScanningState("MANUAL_DEMO_BUTTON");
        break;
      }

      if (safeCooldownUntilMs != 0 && static_cast<long>(now - safeCooldownUntilMs) < 0) {
        break;
      }

      if (checkPirUltrasonicTrigger()) {
        enterScanningState("PIR+ULTRASONIC");
      }
      break;
    }

    // ------------------------------------------------------------------------
    // 2. SCANNING: White LED ON, await ALERT:<Species> or CLEAR from ESP32-CAM
    // ------------------------------------------------------------------------
    case STATE_SCANNING: {
      String reply;
      if (readCamReplyLine(reply)) {
        awaitingCamReply = false;
        Serial.printf("[UART<-CAM] %s\n", reply.c_str());

        if (reply.startsWith("ALERT:")) {
          enterActiveAlertState(reply.substring(6));
        } else {
          enterSafeState(true);
        }
      } else if (awaitingCamReply && (now - camRequestSentMs) >= CAM_RESPONSE_TIMEOUT_MS) {
        Serial.println("[UART<-CAM] Timeout waiting for CAPTURE reply.");
        enterSafeState(true);
      }
      break;
    }

    // ------------------------------------------------------------------------
    // 3. ACTIVE_ALERT: Red LED + intermittent Buzzer + 20s automatic RECHECK
    // ------------------------------------------------------------------------
    case STATE_ACTIVE_ALERT: {
      // Non-blocking Red LED + animal-safe intermittent Buzzer cadence
      unsigned long phase = (now - alertEnteredMs) % ALERT_CYCLE_MS;
      bool pulseOn = (phase < ALERT_PULSE_ON_MS);
      setLeds(false, false, pulseOn);
      digitalWrite(PIN_BUZZER, pulseOn ? HIGH : LOW);

      // Trigger RECHECK every 20 seconds (or immediately on Demo Button press)
      if (!awaitingCamReply && (demoPressed || (now - lastRecheckMs) >= RECHECK_INTERVAL_MS)) {
        lastRecheckMs = now;
        sendCamCommand("RECHECK", true);
      }

      // Non-blocking UART listener for RECHECK response
      if (awaitingCamReply) {
        String reply;
        if (readCamReplyLine(reply)) {
          awaitingCamReply = false;
          Serial.printf("[UART<-CAM] Recheck reply: %s\n", reply.c_str());

          if (reply.startsWith("ALERT:")) {
            String nextSpecies = reply.substring(6);
            nextSpecies.trim();
            if (nextSpecies.length() > 0 && nextSpecies != activeSpecies) {
              activeSpecies = nextSpecies;
              displayLcd("WILDLIFE ALERT!", activeSpecies);
            }
            // Animal still present: reset 20s recheck timer
            lastRecheckMs = millis();
          } else {
            // Animal left road: stop Red LED & Buzzer, enter 60s CAUTION_SLOW
            enterCautionSlowState();
          }
        } else if ((now - camRequestSentMs) >= CAM_RESPONSE_TIMEOUT_MS) {
          // Fail-safe on Wi-Fi hiccup: stay in ACTIVE_ALERT and retry in 20s
          awaitingCamReply = false;
          lastRecheckMs = now;
          Serial.println("[UART<-CAM] RECHECK timeout — staying ACTIVE, retrying in 20s.");
        }
      }
      break;
    }

    // ------------------------------------------------------------------------
    // 4. CAUTION_SLOW: White LED blinking (500ms), Buzzer OFF, 60s countdown
    // ------------------------------------------------------------------------
    case STATE_CAUTION_SLOW: {
      // Blink White LED at 500ms interval
      if ((now - lastCautionBlinkMs) >= CAUTION_BLINK_MS) {
        lastCautionBlinkMs = now;
        cautionLedOn = !cautionLedOn;
        setLeds(false, cautionLedOn, false);
      }

      // Immediately re-scan if motion returns during the 60s GO SLOW buffer
      if (demoPressed) {
        enterScanningState("CAUTION_DEMO_RETRIGGER");
        break;
      }
      if (checkPirUltrasonicTrigger()) {
        enterScanningState("CAUTION_PIR+ULTRASONIC");
        break;
      }

      unsigned long elapsedMs = now - cautionStartMs;
      if (elapsedMs >= CAUTION_DURATION_MS) {
        // 60s caution complete: notify backend to mark CAUTION -> CLEARED
        sendCamCommand("CLEAR_NODE", false);
        enterSafeState(false);
        break;
      }

      int remainingSec = static_cast<int>((CAUTION_DURATION_MS - elapsedMs + 999UL) / 1000UL);
      if (remainingSec != lastDisplayedSec) {
        lastDisplayedSec = remainingSec;
        char line2[17];
        snprintf(line2, sizeof(line2), "Clear in %02ds", remainingSec);
        displayLcd("GO SLOW!", String(line2));
      }
      break;
    }
  }
}
