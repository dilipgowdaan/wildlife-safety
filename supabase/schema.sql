-- ============================================================================
-- WildGuard: IoT-Based Smart Wildlife Road Safety System
-- Supabase PostgreSQL Schema, RLS Policies, Storage Bucket & Realtime Setup
-- Run this complete script in the Supabase SQL Editor.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Roadside Sensor Nodes Table
CREATE TABLE IF NOT EXISTS public.nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    battery_voltage REAL NOT NULL DEFAULT 12.6,
    status TEXT NOT NULL DEFAULT 'ONLINE' CHECK (status IN ('ONLINE', 'OFFLINE', 'MAINTENANCE')),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    wifi_rssi INTEGER NOT NULL DEFAULT -60,
    flash_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    live_stream_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    latest_frame_base64 TEXT,
    latest_frame_at TIMESTAMPTZ
);

-- 2. Wildlife Detection Alerts Table
CREATE TABLE IF NOT EXISTS public.alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id TEXT NOT NULL REFERENCES public.nodes(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    species TEXT NOT NULL,
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    image_url TEXT NOT NULL,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    battery_voltage REAL NOT NULL DEFAULT 12.6,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CAUTION', 'CLEARED', 'RESOLVED')),
    last_verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    caution_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Helpful Indexes for Dashboard Queries & Analytics
CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON public.alerts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON public.alerts (status);
CREATE INDEX IF NOT EXISTS idx_alerts_node_id ON public.alerts (node_id);
CREATE INDEX IF NOT EXISTS idx_alerts_node_status ON public.alerts (node_id, status);
CREATE INDEX IF NOT EXISTS idx_alerts_species ON public.alerts (species);

-- 3. Seed 2 Roadside Nodes in Bannerghatta / Bengaluru Forest Corridor
INSERT INTO public.nodes (id, name, latitude, longitude, battery_voltage, status, last_seen)
VALUES
    (
        'NODE-01',
        'Bannerghatta Main Corridor — North Gate',
        12.8007,
        77.5770,
        12.84,
        'ONLINE',
        NOW()
    ),
    (
        'NODE-02',
        'Ragihalli–Bannerghatta Forest Crossing',
        12.7852,
        77.5914,
        12.52,
        'ONLINE',
        NOW()
    )
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    latitude = EXCLUDED.latitude,
    longitude = EXCLUDED.longitude,
    last_seen = NOW();

-- 4. Row Level Security (RLS) Policies
ALTER TABLE public.nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alerts ENABLE ROW LEVEL SECURITY;

-- Allow dashboard/mobile clients using anon key to read nodes and alerts
DROP POLICY IF EXISTS "Public read access on nodes" ON public.nodes;
CREATE POLICY "Public read access on nodes"
    ON public.nodes FOR SELECT
    TO anon, authenticated
    USING (true);

DROP POLICY IF EXISTS "Service role full access on nodes" ON public.nodes;
CREATE POLICY "Service role full access on nodes"
    ON public.nodes FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Public read access on alerts" ON public.alerts;
CREATE POLICY "Public read access on alerts"
    ON public.alerts FOR SELECT
    TO anon, authenticated
    USING (true);

-- Allow rangers/administrators & dashboard countdown timer to update alert lifecycle statuses
DROP POLICY IF EXISTS "Allow status updates on alerts" ON public.alerts;
CREATE POLICY "Allow status updates on alerts"
    ON public.alerts FOR UPDATE
    TO anon, authenticated
    USING (true)
    WITH CHECK (status IN ('ACTIVE', 'CAUTION', 'CLEARED', 'RESOLVED'));

DROP POLICY IF EXISTS "Service role full access on alerts" ON public.alerts;
CREATE POLICY "Service role full access on alerts"
    ON public.alerts FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 5. Public Storage Bucket: wildlife-images
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'wildlife-images',
    'wildlife-images',
    true,
    10485760,
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE SET
    public = true,
    file_size_limit = 10485760,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp'];

-- Storage Policies: Public Reads & Service-Role Inserts
DROP POLICY IF EXISTS "Public read wildlife images" ON storage.objects;
CREATE POLICY "Public read wildlife images"
    ON storage.objects FOR SELECT
    TO public
    USING (bucket_id = 'wildlife-images');

DROP POLICY IF EXISTS "Service role insert wildlife images" ON storage.objects;
CREATE POLICY "Service role insert wildlife images"
    ON storage.objects FOR INSERT
    TO service_role
    WITH CHECK (bucket_id = 'wildlife-images');

DROP POLICY IF EXISTS "Service role delete wildlife images" ON storage.objects;
CREATE POLICY "Service role delete wildlife images"
    ON storage.objects FOR DELETE
    TO service_role
    USING (bucket_id = 'wildlife-images');

-- 6. Enable Supabase Realtime on alerts & nodes tables
ALTER TABLE public.alerts REPLICA IDENTITY FULL;
ALTER TABLE public.nodes REPLICA IDENTITY FULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'alerts'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.alerts;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'nodes'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.nodes;
    END IF;
END $$;

-- ============================================================================
-- 7. Safe Migration for Existing Databases (Run Safely Without Dropping Tables)
-- ============================================================================
ALTER TABLE public.alerts
    ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS caution_until TIMESTAMPTZ;

ALTER TABLE public.alerts
    DROP CONSTRAINT IF EXISTS alerts_status_check;

ALTER TABLE public.alerts
    ADD CONSTRAINT alerts_status_check
    CHECK (status IN ('ACTIVE', 'CAUTION', 'CLEARED', 'RESOLVED'));

CREATE INDEX IF NOT EXISTS idx_alerts_node_status ON public.alerts (node_id, status);

UPDATE public.alerts
SET last_verified_at = created_at
WHERE last_verified_at IS NULL;

DROP POLICY IF EXISTS "Allow status updates on alerts" ON public.alerts;
CREATE POLICY "Allow status updates on alerts"
    ON public.alerts FOR UPDATE
    TO anon, authenticated
    USING (true)
    WITH CHECK (status IN ('ACTIVE', 'CAUTION', 'CLEARED', 'RESOLVED'));

-- 8. User Accounts Table (Admins / Rangers & Civilians / Drivers)
-- Strict service_role-only RLS so password hashes & salts are never readable from browser/mobile clients.
CREATE TABLE IF NOT EXISTS public.app_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'CIVILIAN' CHECK (role IN ('ADMIN', 'CIVILIAN')),
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_app_users_username_lower ON public.app_users (LOWER(username));

ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on app_users" ON public.app_users;
CREATE POLICY "Service role full access on app_users"
    ON public.app_users FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 9. Safe Migration for Node Health, Remote Flash LED & On-Demand Live Camera Stream
ALTER TABLE public.nodes
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ONLINE',
    ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS wifi_rssi INTEGER NOT NULL DEFAULT -60,
    ADD COLUMN IF NOT EXISTS flash_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS live_stream_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS latest_frame_base64 TEXT,
    ADD COLUMN IF NOT EXISTS latest_frame_at TIMESTAMPTZ;

-- 10. Safe Migration for Bidirectional Road State Sync, Manual LED/Buzzer Overrides, Custom Scrolling LCD & Stream Quality
ALTER TABLE public.nodes
    ADD COLUMN IF NOT EXISTS road_state TEXT NOT NULL DEFAULT 'SAFE',
    ADD COLUMN IF NOT EXISTS active_species TEXT,
    ADD COLUMN IF NOT EXISTS state_command_seq INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS override_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_green BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_white BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_red BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_buzzer BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_lcd_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS override_lcd_line1 TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS override_lcd_line2 TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS lcd_scroll_speed_ms INTEGER NOT NULL DEFAULT 350,
    ADD COLUMN IF NOT EXISTS stream_profile TEXT NOT NULL DEFAULT 'BALANCED';


