import type { TeamMember } from '../types/wildlife';

/**
 * Default 4-member project roster.
 * Edit these names directly here before deploying to Vercel, or use the
 * inline "Edit Team" button on the Team page.
 */
export const DEFAULT_TEAM_MEMBERS: TeamMember[] = [
  {
    id: 'member-1',
    name: 'Team Member 1',
    role: 'Embedded Systems & ESP32 Firmware',
    identifier: 'USN / ID 01',
    focus: 'ESP32 DevKit V1 state machine, PIR + HC-SR04 sensor fusion, LCD & roadside alert hardware.',
  },
  {
    id: 'member-2',
    name: 'Team Member 2',
    role: 'Computer Vision & AI Pipeline',
    identifier: 'USN / ID 02',
    focus: 'ESP32-CAM VGA capture pipeline, Gemini Vision detection tuning, and bounding-box inference optimization.',
  },
  {
    id: 'member-3',
    name: 'Team Member 3',
    role: 'Full-Stack Dashboard & Cloud Backend',
    identifier: 'USN / ID 03',
    focus: 'React operations console, Leaflet corridor map, Supabase Realtime schema, and Vercel serverless API.',
  },
  {
    id: 'member-4',
    name: 'Team Member 4',
    role: 'Mobile Companion & Field Testing',
    identifier: 'USN / ID 04',
    focus: 'Expo ranger mobile alerts, 20-second re-verification & 60-second GO SLOW testing, and documentation.',
  },
];
