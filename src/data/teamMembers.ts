import type { TeamMember } from '../types/wildlife';

/**
 * Default 4-member project roster.
 * Edit these names directly here before deploying to Vercel, or use the
 * inline "Edit Team" button on the Team page.
 */
export const DEFAULT_TEAM_MEMBERS: TeamMember[] = [
  {
    id: 'member-1',
    name: 'Thanushree TV',
    role: 'Embedded Systems & ESP32 Firmware',
    identifier: 'Lateral Entry',
    focus: 'ESP32 DevKit V1 state machine, PIR + HC-SR04 sensor fusion, LCD & roadside alert hardware.',
  },
  {
    id: 'member-2',
    name: 'Shravani',
    role: 'Computer Vision & AI Pipeline',
    identifier: '1VI24EC134',
    focus: 'ESP32-CAM VGA capture pipeline, Gemini Vision detection tuning, and bounding-box inference optimization.',
  },
  {
    id: 'member-3',
    name: 'Thanushree S',
    role: 'Full-Stack Dashboard & Cloud Backend',
    identifier: '1VI24EC129',
    focus: 'React operations console, Leaflet corridor map, Supabase Realtime schema, and Vercel serverless API.',
  },
  {
    id: 'member-4',
    name: 'Spandana',
    role: 'Mobile Companion & Field Testing',
    identifier: '1VI24EC123',
    focus: 'Expo ranger mobile alerts, 20-second re-verification & 60-second GO SLOW testing, and documentation.',
  },
];
