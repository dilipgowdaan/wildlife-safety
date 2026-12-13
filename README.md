# WildGuard — IoT-Based Smart Wildlife Road Safety System

Real-time roadside wildlife detection platform combining **ESP32 DevKit V1** (PIR + Ultrasonic sensor fusion, 4-state alert/caution controller), **ESP32-CAM** (VGA JPEG capture), **Gemini Vision (`gemini-3.5-flash-lite`)**, **Supabase** (PostgreSQL + Storage + Realtime), a **React + Vite Dashboard**, and an **Expo Ranger Companion App**.

## Deploy to Vercel (Single Project)

This repository is pre-configured with `vercel.json` and `api/index.ts` so both the React dashboard and all `/api/*` endpoints deploy together on one Vercel domain.

1. Push this repository to GitHub.
2. In Vercel, click **Add New → Project** and import your GitHub repo (leave **Root Directory** as `.`).
3. Add these **Environment Variables** in Vercel Project Settings:
   - `GEMINI_API_KEY` — Your active Google AI Studio Gemini API key
   - `GEMINI_MODEL` — `gemini-3.5-flash-lite`
   - `SUPABASE_URL` — `https://<your-project>.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY` — Your Supabase `service_role` (or `sb_secret_...`) key
   - `VITE_SUPABASE_URL` — Same Supabase project URL
   - `VITE_SUPABASE_ANON_KEY` — Your Supabase public `anon` (or `sb_publishable_...`) key
4. Click **Deploy**.
5. Once live, verify `https://<your-app>.vercel.app/api/health` returns `"status": "ok"` and `"supabase_status": "connected"`.

## Database Setup

Run `supabase/schema.sql` in the **Supabase SQL Editor** (if you already created the tables earlier, run the **Section 7 Safe Migration** block at the bottom of `supabase/schema.sql`).

## Connect ESP32-CAM to Your Live Vercel App

In `firmware/esp32_cam/esp32_cam.ino` (or `firmware/test_esp32_cam/test_esp32_cam.ino`), set:

```cpp
const char *API_HOST = "your-app-name.vercel.app"; // without https://
const uint16_t API_PORT = 443;
const bool USE_HTTPS = true;
```
