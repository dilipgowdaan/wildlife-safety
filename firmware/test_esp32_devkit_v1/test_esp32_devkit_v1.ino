/*
 * ============================================================================
 * WildGuard — Bench Test Sketch 1: ESP32 DevKit V1 (Trigger & Serial Monitor)
 * ============================================================================
 * Purpose:
 *   Quickly test ESP32 DevKit V1 <-> ESP32-CAM communication + Roboflow AI +
 *   Live Webpage sync without needing PIR, Ultrasonic, or LCD wired up yet!
 *
 * WIRING (Only 3 Wires between DevKit V1 and ESP32-CAM!):
 *   - DevKit V1 GPIO 17 (TX2)  --->  ESP32-CAM GPIO 14 (RX1)
 *   - DevKit V1 GPIO 16 (RX2)  <---  ESP32-CAM GPIO 15 (TX1)
 *   - DevKit V1 GND            ----  ESP32-CAM GND (Common Ground)
 *
 *   (Using GPIO 14 & 15 on ESP32-CAM keeps USB Serial Monitor free on BOTH
 *    boards so you can watch logs and flash without unplugging jumper wires!)
 *
 * HOW TO TEST:
 *   1. Flash this sketch to ESP32 DevKit V1.
 *   2. Open Arduino Serial Monitor at 115200 baud.
 *   3. Either type "c" and press Enter in Serial Monitor, OR press the onboard
 *      BOOT button (GPIO 0) on the DevKit V1.
 *   4. DevKit sends CAPTURE to ESP32-CAM -> ESP32-CAM captures JPEG -> sends
 *      photo to WildGuard /api/detect (Roboflow AI + Supabase) -> prints full
 *      result here in Serial Monitor AND updates the live webpage!
 * ============================================================================
 */

#include <Arduino.h>

constexpr uint8_t  PIN_CAM_RX2    = 16;  // Connect to ESP32-CAM GPIO 15 (TX1)
constexpr uint8_t  PIN_CAM_TX2    = 17;  // Connect to ESP32-CAM GPIO 14 (RX1)
constexpr uint8_t  PIN_BOOT_BTN   = 0;   // Onboard BOOT button on DevKit V1 (Active LOW)
constexpr uint8_t  PIN_ONBOARD_LED = 2;  // Onboard Blue LED on DevKit V1

constexpr uint32_t USB_BAUD       = 115200;
constexpr uint32_t CAM_UART_BAUD  = 115200;
constexpr unsigned long RESPONSE_TIMEOUT_MS = 25000UL; // 25s max for Wi-Fi + AI + Supabase upload

bool lastBtnState = HIGH;
unsigned long lastBtnDebounce = 0;

void flushCamRx() {
  while (Serial2.available() > 0) {
    Serial2.read();
  }
}

void triggerCaptureTest(const char *source) {
  Serial.println();
  Serial.println("============================================================");
  Serial.printf("[DEVKIT] Triggered via %s\n", source);
  Serial.println("[DEVKIT -> CAM] Sending command: CAPTURE");
  Serial.println("Waiting for ESP32-CAM photo capture + Roboflow AI result...");

  digitalWrite(PIN_ONBOARD_LED, HIGH);
  flushCamRx();
  Serial2.print("CAPTURE\n");
  Serial2.flush();

  unsigned long startMs = millis();
  String line = "";
  bool gotFinalReply = false;

  while ((millis() - startMs) < RESPONSE_TIMEOUT_MS) {
    while (Serial2.available() > 0) {
      char c = static_cast<char>(Serial2.read());
      if (c == '\n') {
        line.trim();
        if (line.length() > 0) {
          // Forward live progress messages from ESP32-CAM straight to Serial Monitor
          if (line.startsWith("LOG:")) {
            Serial.printf("[CAM] %s\n", line.substring(4).c_str());
          } else if (line.startsWith("ALERT:")) {
            // Format: ALERT:<Species>|<Confidence%>|<LatencyMs>|<SavedYesNo>|<ImageUrl>
            Serial.println("------------------------------------------------------------");
            Serial.println("[RESULT] WILDLIFE DETECTED!");
            Serial.printf("  Raw Reply : %s\n", line.c_str());

            int p1 = line.indexOf('|');
            int p2 = p1 > 0 ? line.indexOf('|', p1 + 1) : -1;
            int p3 = p2 > 0 ? line.indexOf('|', p2 + 1) : -1;
            int p4 = p3 > 0 ? line.indexOf('|', p3 + 1) : -1;

            String species    = (p1 > 0) ? line.substring(6, p1) : line.substring(6);
            String confidence = (p1 > 0 && p2 > 0) ? line.substring(p1 + 1, p2) : "N/A";
            String latency    = (p2 > 0 && p3 > 0) ? line.substring(p2 + 1, p3) : "N/A";
            String savedFlag  = (p3 > 0 && p4 > 0) ? line.substring(p3 + 1, p4) : "N/A";
            String photoUrl   = (p4 > 0) ? line.substring(p4 + 1) : "";

            Serial.printf("  Species   : %s\n", species.c_str());
            Serial.printf("  Confidence: %s\n", confidence.c_str());
            Serial.printf("  Latency   : %s ms\n", latency.c_str());
            Serial.printf("  Web/DB    : %s\n", savedFlag.c_str());
            if (photoUrl.length() > 0) {
              Serial.printf("  Photo URL : %s\n", photoUrl.c_str());
            }
            Serial.println("------------------------------------------------------------");

            // Blink onboard LED 5 times to indicate confirmed wildlife alert
            for (int i = 0; i < 5; i++) {
              digitalWrite(PIN_ONBOARD_LED, LOW);
              delay(120);
              digitalWrite(PIN_ONBOARD_LED, HIGH);
              delay(120);
            }
            gotFinalReply = true;
            break;
          } else if (line.startsWith("CLEAR")) {
            Serial.println("------------------------------------------------------------");
            Serial.printf("[RESULT] ROAD CLEAR — No wildlife detected (%s)\n", line.c_str());
            Serial.println("------------------------------------------------------------");
            gotFinalReply = true;
            break;
          } else if (line.startsWith("ERROR:")) {
            Serial.println("------------------------------------------------------------");
            Serial.printf("[ERROR] ESP32-CAM reported: %s\n", line.substring(6).c_str());
            Serial.println("------------------------------------------------------------");
            gotFinalReply = true;
            break;
          } else {
            Serial.printf("[CAM RAW] %s\n", line.c_str());
          }
          line = "";
        }
      } else if (c != '\r') {
        line += c;
      }
    }
    if (gotFinalReply) break;
    delay(10);
  }

  digitalWrite(PIN_ONBOARD_LED, LOW);

  if (!gotFinalReply) {
    Serial.println("[TIMEOUT] No reply from ESP32-CAM within 25 seconds.");
    Serial.println("Check wiring: DevKit TX2(17)->CAM IO14, DevKit RX2(16)<-CAM IO15, GND-GND.");
  }
  Serial.println("Ready! Type 'c' + Enter (or press BOOT button) to capture again.");
}

void setup() {
  Serial.begin(USB_BAUD);
  Serial2.begin(CAM_UART_BAUD, SERIAL_8N1, PIN_CAM_RX2, PIN_CAM_TX2);

  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);
  pinMode(PIN_ONBOARD_LED, OUTPUT);
  digitalWrite(PIN_ONBOARD_LED, LOW);

  delay(400);
  Serial.println();
  Serial.println("============================================================");
  Serial.println(" WildGuard — ESP32 DevKit V1 Bench Test Ready");
  Serial.println(" Wiring: DevKit GPIO17->CAM IO14 | GPIO16<-CAM IO15 | GND-GND");
  Serial.println(" Type 'c' + Enter (or press BOOT button) to trigger capture!");
  Serial.println("============================================================");
}

void loop() {
  // 1. Trigger via Serial Monitor command ('c' or 'C')
  if (Serial.available() > 0) {
    String cmd = Serial.readStringUntil('\n');
    cmd.trim();
    cmd.toLowerCase();
    if (cmd == "c" || cmd == "capture" || cmd == "test") {
      triggerCaptureTest("SERIAL_MONITOR");
    } else if (cmd == "ping") {
      Serial.println("[DEVKIT -> CAM] Sending PING...");
      Serial2.print("PING\n");
    }
  }

  // 2. Trigger via onboard BOOT button (GPIO 0)
  bool btn = digitalRead(PIN_BOOT_BTN);
  if (btn != lastBtnState) {
    lastBtnDebounce = millis();
    lastBtnState = btn;
  }
  if ((millis() - lastBtnDebounce) > 60 && btn == LOW) {
    while (digitalRead(PIN_BOOT_BTN) == LOW) {
      delay(10);
    }
    triggerCaptureTest("ONBOARD_BOOT_BUTTON");
  }

  // 3. Print any unsolicited messages (e.g. PONG or boot logs) from ESP32-CAM
  while (Serial2.available() > 0) {
    String msg = Serial2.readStringUntil('\n');
    msg.trim();
    if (msg.length() > 0) {
      Serial.printf("[CAM] %s\n", msg.c_str());
    }
  }

  delay(15);
}
