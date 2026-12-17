export type StreamProfile = 'FAST' | 'BALANCED' | 'SHARP';
export type RoadState = 'SAFE' | 'ALERT' | 'CAUTION';

export interface SensorNode {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  battery_voltage: number;
  status: 'ONLINE' | 'OFFLINE' | 'MAINTENANCE';
  last_seen: string;
  wifi_rssi?: number;
  flash_enabled?: boolean;
  live_stream_enabled?: boolean;
  latest_frame_at?: string | null;
  stream_profile?: StreamProfile;
  road_state?: RoadState;
  active_species?: string | null;
  state_command_seq?: number;
  override_enabled?: boolean;
  override_green?: boolean;
  override_white?: boolean;
  override_red?: boolean;
  override_buzzer?: boolean;
  override_lcd_enabled?: boolean;
  override_lcd_line1?: string;
  override_lcd_line2?: string;
  lcd_scroll_speed_ms?: number;
  is_virtual?: boolean;
}

export type AlertStatus = 'ACTIVE' | 'CAUTION' | 'CLEARED' | 'RESOLVED';

export interface WildlifeAlert {
  id: string;
  node_id: string;
  species: string;
  confidence: number;
  image_url: string;
  latitude: number;
  longitude: number;
  battery_voltage: number;
  status: AlertStatus;
  last_verified_at?: string;
  caution_until?: string | null;
  created_at: string;
}

export interface BoundingBoxPrediction {
  class: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type RoboflowPrediction = BoundingBoxPrediction;

export interface DetectResponse {
  alert: boolean;
  state?: 'SAFE' | 'ACTIVE' | 'CAUTION';
  caution_seconds?: number;
  caution_until?: string | null;
  is_recheck?: boolean;
  alert_id?: string | null;
  species: string | null;
  confidence: number;
  latency_ms: number;
  inference_ms?: number;
  total_ms?: number;
  image_url: string | null;
  saved_to_db: boolean;
  save_reason?: string;
  engine_used?: 'gemini-vision' | 'ensemble' | 'roboflow';
  model_used?: string;
  predictions: BoundingBoxPrediction[];
}

export interface HealthDiagnostics {
  gemini_configured?: boolean;
  supabase_url_valid: boolean;
  supabase_service_key_type: 'unset' | 'service_role' | 'anon' | 'sb_secret' | 'sb_publishable' | 'unknown';
  supabase_schema_missing: boolean;
  vite_supabase_url_set: boolean;
  vite_supabase_anon_key_set: boolean;
  vite_api_base_url_set: boolean;
}

export interface HealthResponse {
  status: string;
  service: string;
  gemini_model?: string;
  gemini_configured?: boolean;
  roboflow_model_id: string;
  roboflow_configured: boolean;
  vision_configured?: boolean;
  supabase_status: string;
  storage_mode?: 'supabase' | 'session';
  diagnostics?: HealthDiagnostics;
  timestamp: string;
}

export type ActiveView = 'operations' | 'test-lab' | 'analytics' | 'node-cam' | 'team';

export type UserRole = 'ADMIN' | 'CIVILIAN';

export interface AuthUser {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

export interface ManagedAccount {
  id: string;
  username: string;
  full_name: string;
  role: UserRole;
  created_at: string;
}

export interface TeamMember {
  id: string;
  name: string;
  role: string;
  identifier: string;
  focus: string;
}
