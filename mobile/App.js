// ============================================================================
// WildGuard — Dual-Mode Companion Mobile App (React Native + Expo)
// Supports both Civilian (Driver / Commuter) and Admin (Forest Ranger) roles
// ============================================================================
// Configure these Expo public environment variables in .env before running:
//   EXPO_PUBLIC_API_BASE_URL=https://your-wildguard-app.vercel.app
//   EXPO_PUBLIC_SUPABASE_URL=https://your-project-id.supabase.co
//   EXPO_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
// ============================================================================

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import * as Notifications from 'expo-notifications';
import { createClient } from '@supabase/supabase-js';

// Configure foreground notification behavior
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

const DEFAULT_API_BASE_URL = 'https://wildlife-safety.vercel.app';
const API_BASE_URL = (process.env.EXPO_PUBLIC_API_BASE_URL || DEFAULT_API_BASE_URL)
  .trim()
  .replace(/\/+$/, '');
const SUPABASE_URL = (process.env.EXPO_PUBLIC_SUPABASE_URL || '').trim();
const SUPABASE_ANON_KEY = (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || '').trim();

function isValidSupabaseUrl(rawUrl) {
  if (!rawUrl || /your-|placeholder|example\.com|my_/i.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = (parsed.hostname || '').toLowerCase();
    // Require genuine .supabase.co hostname (blocks typos like .supbase.co causing UnknownHostException)
    return host.endsWith('.supabase.co') && host.length > '.supabase.co'.length;
  } catch {
    return false;
  }
}

function isValidAnonKey(rawKey) {
  return Boolean(
    rawKey &&
      rawKey.length > 20 &&
      !/your-|placeholder|example/i.test(rawKey)
  );
}

const supabase =
  isValidSupabaseUrl(SUPABASE_URL) && isValidAnonKey(SUPABASE_ANON_KEY)
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false },
      })
    : null;

const NODE_OFFLINE_THRESHOLD_MS = 130 * 1000;

function isVirtualNode(node) {
  return Boolean(node?.is_virtual) || node?.id === 'NODE-02';
}

function isNodeOffline(node, nowMs = Date.now()) {
  if (!node) return true;
  if (isVirtualNode(node)) return false;
  if (node.status === 'OFFLINE') return true;
  if (node.status === 'MAINTENANCE') return false;
  const lastMs = Date.parse(node.last_seen || '');
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs > NODE_OFFLINE_THRESHOLD_MS;
}

function formatRelativeTime(isoString, nowMs = Date.now()) {
  if (!isoString) return 'Unknown time';
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(isoString).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(isoString).toLocaleString();
}

function getCautionRemainingSec(item, nowMs) {
  const expiryMs = item.caution_until
    ? new Date(item.caution_until).getTime()
    : new Date(item.last_verified_at || item.created_at).getTime() + 60000;
  if (!Number.isFinite(expiryMs)) return 0;
  return Math.max(0, Math.ceil((expiryMs - nowMs) / 1000));
}

export default function App() {
  // Auth session kept strictly in memory (never persisted to cleartext local storage)
  const [authToken, setAuthToken] = useState(null);
  const [authUser, setAuthUser] = useState(null);

  // Auth screen state
  const [checkingAuthStatus, setCheckingAuthStatus] = useState(true);
  const [needsAdminSetup, setNeedsAdminSetup] = useState(false);
  const [adminUsername, setAdminUsername] = useState('Admin');
  const [authMode, setAuthMode] = useState('login'); // 'login' | 'register' | 'setup'
  const [fullNameInput, setFullNameInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState(null);

  // Live alerts & roadside node health state
  const [nodes, setNodes] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [filterMode, setFilterMode] = useState('ACTIVE'); // 'ACTIVE' (ACTIVE + CAUTION) | 'ALL'
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [resolvingId, setResolvingId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [nodeActionId, setNodeActionId] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isAdmin = authUser?.role === 'ADMIN';

  // Check backend auth bootstrap status on startup
  useEffect(() => {
    if (!API_BASE_URL) {
      setCheckingAuthStatus(false);
      return;
    }
    let active = true;
    fetch(`${API_BASE_URL}/api/auth/status`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        const needsSetup = Boolean(data.needsAdminSetup);
        const defaultAdmin = data.adminUsername || 'Admin';
        setNeedsAdminSetup(needsSetup);
        setAdminUsername(defaultAdmin);
        if (needsSetup) {
          setAuthMode('setup');
          setUsernameInput(defaultAdmin);
          setFullNameInput('Lead Ranger Admin');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setCheckingAuthStatus(false);
      });

    return () => {
      active = false;
    };
  }, []);

  // Request local notification permissions + Android high-priority channel
  useEffect(() => {
    (async () => {
      try {
        const { status: existingStatus } = await Notifications.getPermissionsAsync();
        if (existingStatus !== 'granted') {
          await Notifications.requestPermissionsAsync();
        }
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync('wildlife-alerts', {
            name: 'Wildlife Corridor Alerts',
            importance: Notifications.AndroidImportance.MAX,
            vibrationPattern: [0, 350, 200, 350],
            lightColor: '#DC2626',
          });
        }
      } catch (err) {
        console.warn('Notification setup warning:', err);
      }
    })();
  }, []);

  const handleSignOut = useCallback(() => {
    setAuthToken(null);
    setAuthUser(null);
    setPasswordInput('');
    setConfirmPasswordInput('');
    setAuthError(null);
    setNodes([]);
    setAlerts([]);
  }, []);

  const switchAuthMode = (nextMode) => {
    setAuthMode(nextMode);
    setAuthError(null);
    setPasswordInput('');
    setConfirmPasswordInput('');
    if (nextMode === 'setup') {
      setUsernameInput(adminUsername);
      setFullNameInput('Lead Ranger Admin');
    } else if (nextMode === 'register') {
      if (usernameInput.toLowerCase() === adminUsername.toLowerCase()) {
        setUsernameInput('');
      }
      if (fullNameInput === 'Lead Ranger Admin') {
        setFullNameInput('');
      }
    }
  };

  const handleAuthSubmit = async () => {
    setAuthError(null);

    if (!API_BASE_URL) {
      setAuthError('Set EXPO_PUBLIC_API_BASE_URL in your Expo .env file to connect to WildGuard.');
      return;
    }

    const trimmedUsername = usernameInput.trim();
    const trimmedFullName = fullNameInput.trim();

    if (!trimmedUsername) {
      setAuthError('Please enter your username.');
      return;
    }

    if (authMode === 'register' || authMode === 'setup') {
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(trimmedUsername)) {
        setAuthError('Username must be 3–32 characters (letters, numbers, ., _, -).');
        return;
      }
      if (authMode === 'register' && trimmedFullName.length < 2) {
        setAuthError('Please enter your full name.');
        return;
      }
      if (passwordInput.length < 6) {
        setAuthError('Password must be at least 6 characters.');
        return;
      }
      if (passwordInput !== confirmPasswordInput) {
        setAuthError('Passwords do not match.');
        return;
      }
    } else if (!passwordInput) {
      setAuthError('Please enter your password.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const endpoint =
        authMode === 'setup'
          ? `${API_BASE_URL}/api/auth/setup`
          : authMode === 'register'
          ? `${API_BASE_URL}/api/auth/register`
          : `${API_BASE_URL}/api/auth/login`;

      const payload =
        authMode === 'login'
          ? { username: trimmedUsername, password: passwordInput }
          : {
              username: trimmedUsername,
              full_name:
                trimmedFullName || (authMode === 'setup' ? 'Lead Ranger Admin' : trimmedUsername),
              password: passwordInput,
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.needsAdminSetup) {
          setNeedsAdminSetup(true);
          setAuthMode('setup');
          setUsernameInput(adminUsername);
        }
        setAuthError(data.error || 'Authentication failed. Check your credentials.');
        return;
      }

      if (data.token && data.user) {
        setAuthToken(data.token);
        setAuthUser(data.user);
        setPasswordInput('');
        setConfirmPasswordInput('');
      } else {
        setAuthError('Incomplete session response from server.');
      }
    } catch {
      setAuthError('Unable to reach the WildGuard server. Check EXPO_PUBLIC_API_BASE_URL.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const triggerLocalAlert = useCallback(
    async (record) => {
      Vibration.vibrate([0, 300, 150, 300, 150, 400]);

      const title = isAdmin
        ? `Ranger Alert: ${record.species}`
        : `Wildlife on Highway: ${record.species}`;
      const body = isAdmin
        ? `${record.node_id} detected ${record.species} (${Math.round(
            (record.confidence || 0) * 100
          )}% match). Tap to navigate or clear.`
        : `Slow down near ${record.node_id}. ${record.species} spotted near the road. Dim headlights and do not honk.`;

      try {
        await Notifications.scheduleNotificationAsync({
          content: {
            title,
            body,
            sound: true,
            priority: Notifications.AndroidNotificationPriority.MAX,
            data: { alertId: record.id, nodeId: record.node_id },
          },
          trigger: null,
        });
      } catch (err) {
        console.warn('Failed to dispatch local notification:', err);
      }
    },
    [isAdmin]
  );

  const fetchNodes = useCallback(async () => {
    if (!authToken) return;
    try {
      if (API_BASE_URL) {
        const res = await fetch(`${API_BASE_URL}/api/nodes`);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.nodes)) {
            setNodes(data.nodes);
            return;
          }
        }
      }
      if (supabase) {
        const { data, error } = await supabase
          .from('nodes')
          .select(
            'id, name, latitude, longitude, status, last_seen, wifi_rssi, flash_enabled, live_stream_enabled, road_state, active_species, override_enabled, override_lcd_enabled'
          )
          .order('id', { ascending: true });
        if (!error && Array.isArray(data)) {
          setNodes(data);
        }
      }
    } catch {
      // Keep existing node list on transient network blip
    }
  }, [authToken]);

  const fetchAlerts = useCallback(async () => {
    if (!authToken) return;
    try {
      setErrorMsg(null);
      await fetchNodes();
      if (supabase) {
        const { data, error } = await supabase
          .from('alerts')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100);

        if (!error) {
          setAlerts(data || []);
          return;
        }
      }
      if (API_BASE_URL) {
        const res = await fetch(`${API_BASE_URL}/api/alerts`);
        if (!res.ok) throw new Error('Unable to load alerts from WildGuard API.');
        const data = await res.json();
        setAlerts(Array.isArray(data.alerts) ? data.alerts : []);
      } else {
        setErrorMsg('Configure EXPO_PUBLIC_API_BASE_URL or a valid EXPO_PUBLIC_SUPABASE_URL.');
      }
    } catch (err) {
      setErrorMsg(err.message || 'Failed to load wildlife alerts.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [authToken, fetchNodes]);

  // Initial load + Supabase Realtime subscription + 30s node health polling
  useEffect(() => {
    if (!authToken) return undefined;
    setLoading(true);
    fetchAlerts();

    const nodePollId = setInterval(() => {
      fetchNodes();
    }, 30000);

    if (!supabase) {
      const pollId = setInterval(() => {
        fetchAlerts();
      }, 10000);
      return () => {
        clearInterval(nodePollId);
        clearInterval(pollId);
      };
    }

    const channel = supabase
      .channel('wildguard-mobile-alerts-realtime')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'alerts' },
        (payload) => {
          const newAlert = payload.new;
          setAlerts((prev) => {
            if (prev.some((item) => item.id === newAlert.id)) return prev;
            return [newAlert, ...prev];
          });
          if (newAlert.status === 'ACTIVE') {
            triggerLocalAlert(newAlert);
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'alerts' },
        (payload) => {
          const updated = payload.new;
          setAlerts((prev) =>
            prev.map((item) => (item.id === updated.id ? updated : item))
          );
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'alerts' },
        (payload) => {
          const deletedId = payload.old?.id;
          if (deletedId) {
            setAlerts((prev) => prev.filter((item) => item.id !== deletedId));
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'nodes' },
        () => {
          fetchNodes();
        }
      )
      .subscribe();

    return () => {
      clearInterval(nodePollId);
      supabase.removeChannel(channel);
    };
  }, [authToken, fetchAlerts, fetchNodes, triggerLocalAlert]);

  const hasLiveAlerts = useMemo(
    () => alerts.some((a) => a.status === 'ACTIVE' || a.status === 'CAUTION'),
    [alerts]
  );

  // Live ticker: 1s while ACTIVE/CAUTION alerts exist, 5s otherwise to update heartbeat ages & 130s offline check
  useEffect(() => {
    if (!authToken) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), hasLiveAlerts ? 1000 : 5000);
    return () => clearInterval(timer);
  }, [authToken, hasLiveAlerts]);

  const handleNavigateToNode = useCallback((lat, lng, nodeId) => {
    const label = encodeURIComponent(`WildGuard ${nodeId}`);
    const googleMapsUrl =
      Platform.OS === 'ios'
        ? `https://maps.google.com/?q=${lat},${lng}`
        : `geo:${lat},${lng}?q=${lat},${lng}(${label})`;
    const webFallback = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

    Linking.canOpenURL(googleMapsUrl)
      .then((supported) => Linking.openURL(supported ? googleMapsUrl : webFallback))
      .catch(() => Linking.openURL(webFallback));
  }, []);

  // Admin-only: Mark alert cleared through authenticated backend (with Supabase fallback)
  const handleMarkCleared = useCallback(
    async (alertId) => {
      if (!isAdmin || !authToken) return;
      setResolvingId(alertId);
      try {
        if (API_BASE_URL) {
          const res = await fetch(
            `${API_BASE_URL}/api/alerts/${encodeURIComponent(alertId)}/acknowledge`,
            {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${authToken}`,
              },
              body: JSON.stringify({ status: 'CLEARED' }),
            }
          );
          if (res.status === 401) {
            handleSignOut();
            return;
          }
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || 'Unable to clear alert.');
          }
        } else if (supabase) {
          const { error } = await supabase
            .from('alerts')
            .update({ status: 'CLEARED', caution_until: null })
            .eq('id', alertId);
          if (error) throw error;
        }

        setAlerts((prev) =>
          prev.map((item) =>
            item.id === alertId ? { ...item, status: 'CLEARED', caution_until: null } : item
          )
        );
        await fetchNodes();
      } catch (err) {
        Alert.alert('Update Failed', err.message || 'Unable to update alert status.');
      } finally {
        setResolvingId(null);
      }
    },
    [isAdmin, authToken, fetchNodes, handleSignOut]
  );

  // Admin-only: Force clear all active/caution alerts for node + reset ESP32 road_state to SAFE
  const handleAdminClearNode = useCallback(
    async (nodeId) => {
      if (!isAdmin || !authToken || !API_BASE_URL) return;
      setNodeActionId(nodeId);
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/nodes/${encodeURIComponent(nodeId)}/admin-clear`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${authToken}` },
          }
        );
        if (res.status === 401) {
          handleSignOut();
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Unable to clear ${nodeId}.`);
        }
        setAlerts((prev) =>
          prev.map((item) =>
            item.node_id === nodeId && (item.status === 'ACTIVE' || item.status === 'CAUTION')
              ? { ...item, status: 'CLEARED', caution_until: null }
              : item
          )
        );
        await fetchNodes();
        Alert.alert('Road Reset Safe', `${nodeId} cleared and roadside signal reset to SAFE.`);
      } catch (err) {
        Alert.alert('Reset Failed', err.message || 'Could not reset roadside node.');
      } finally {
        setNodeActionId(null);
      }
    },
    [isAdmin, authToken, fetchNodes, handleSignOut]
  );

  // Admin-only: Return node LED/buzzer & LCD overrides back to Automatic road-safety mode
  const handleReturnToAuto = useCallback(
    async (nodeId) => {
      if (!isAdmin || !authToken || !API_BASE_URL) return;
      setNodeActionId(nodeId);
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/nodes/${encodeURIComponent(nodeId)}/settings`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              override_enabled: false,
              override_green: false,
              override_white: false,
              override_red: false,
              override_buzzer: false,
              override_lcd_enabled: false,
            }),
          }
        );
        if (res.status === 401) {
          handleSignOut();
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Unable to reset ${nodeId} overrides.`);
        }
        await fetchNodes();
        Alert.alert('Auto Mode Restored', `${nodeId} LEDs, buzzer, and LCD returned to Auto mode.`);
      } catch (err) {
        Alert.alert('Action Failed', err.message || 'Could not return node to auto mode.');
      } finally {
        setNodeActionId(null);
      }
    },
    [isAdmin, authToken, fetchNodes, handleSignOut]
  );

  // Admin-only: Delete alert + stored Supabase Storage photo
  const handleDeleteAlert = useCallback(
    (item) => {
      if (!isAdmin || !authToken || !API_BASE_URL) return;
      Alert.alert(
        'Delete Alert & Photo',
        `Permanently remove this ${item.species} record and its stored capture image?`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: async () => {
              setDeletingId(item.id);
              try {
                const res = await fetch(
                  `${API_BASE_URL}/api/alerts/${encodeURIComponent(item.id)}`,
                  {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${authToken}` },
                  }
                );
                if (res.status === 401) {
                  handleSignOut();
                  return;
                }
                if (!res.ok) {
                  const errData = await res.json().catch(() => ({}));
                  throw new Error(errData.error || 'Delete failed.');
                }
                setAlerts((prev) => prev.filter((a) => a.id !== item.id));
                await fetchNodes();
              } catch (err) {
                Alert.alert('Delete Failed', err.message || 'Could not delete alert.');
              } finally {
                setDeletingId(null);
              }
            },
          },
        ]
      );
    },
    [isAdmin, authToken, fetchNodes, handleSignOut]
  );

  const visibleAlerts = useMemo(() => {
    if (filterMode === 'ACTIVE') {
      return alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'CAUTION');
    }
    return alerts;
  }, [alerts, filterMode]);

  const activeAlertsList = useMemo(
    () => alerts.filter((a) => a.status === 'ACTIVE'),
    [alerts]
  );

  const cautionAlertsList = useMemo(
    () => alerts.filter((a) => a.status === 'CAUTION'),
    [alerts]
  );

  // ============================================================================
  // 1. UNIFIED SIGN-IN / CREATE ACCOUNT / FIRST-RUN ADMIN SETUP SCREEN
  // ============================================================================
  if (!authToken || !authUser) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <StatusBar barStyle="light-content" backgroundColor="#060B10" />
        <KeyboardAvoidingView
          style={styles.flexOne}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <ScrollView
            contentContainerStyle={styles.authScrollContent}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.authBrandBlock}>
              <Text style={styles.authEyebrow}>WILDGUARD CORRIDOR SAFETY</Text>
              <Text style={styles.authTitle}>
                {authMode === 'setup'
                  ? 'Initialize Admin Account'
                  : authMode === 'register'
                  ? 'Create Driver Account'
                  : 'Sign in to WildGuard'}
              </Text>
              <Text style={styles.authSubtitle}>
                {authMode === 'setup'
                  ? 'Set your Ranger Administrator password once to unlock full field dispatch.'
                  : authMode === 'register'
                  ? 'Register as a Civilian Driver to receive real-time highway wildlife warnings.'
                  : 'Use your Ranger Admin or Civilian Driver account to access live corridor alerts.'}
              </Text>
            </View>

            <View style={styles.authCard}>
              {/* Segmented Auth Mode Tabs */}
              <View style={styles.segmentWrap}>
                {needsAdminSetup ? (
                  <TouchableOpacity
                    style={[styles.segmentBtn, authMode === 'setup' && styles.segmentBtnEmerald]}
                    onPress={() => switchAuthMode('setup')}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        authMode === 'setup' && styles.segmentTextActive,
                      ]}
                    >
                      Admin Setup
                    </Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  style={[styles.segmentBtn, authMode === 'login' && styles.segmentBtnActive]}
                  onPress={() => switchAuthMode('login')}
                >
                  <Text
                    style={[styles.segmentText, authMode === 'login' && styles.segmentTextActive]}
                  >
                    Sign In
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.segmentBtn, authMode === 'register' && styles.segmentBtnActive]}
                  onPress={() => switchAuthMode('register')}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      authMode === 'register' && styles.segmentTextActive,
                    ]}
                  >
                    Create Account
                  </Text>
                </TouchableOpacity>
              </View>

              {checkingAuthStatus ? (
                <View style={styles.authLoadingBox}>
                  <ActivityIndicator size="small" color="#10B981" />
                  <Text style={styles.authHint}>Connecting to WildGuard server...</Text>
                </View>
              ) : (
                <View style={styles.formGap}>
                  {(authMode === 'register' || authMode === 'setup') && (
                    <View style={styles.inputGroup}>
                      <Text style={styles.inputLabel}>Full Name</Text>
                      <TextInput
                        style={styles.textInput}
                        value={fullNameInput}
                        onChangeText={setFullNameInput}
                        placeholder={authMode === 'setup' ? 'Lead Ranger Admin' : 'e.g. Aarav Kumar'}
                        placeholderTextColor="#64748B"
                        autoCapitalize="words"
                      />
                    </View>
                  )}

                  <View style={styles.inputGroup}>
                    <Text style={styles.inputLabel}>Username</Text>
                    <TextInput
                      style={styles.textInput}
                      value={usernameInput}
                      onChangeText={setUsernameInput}
                      placeholder={
                        authMode === 'register' ? 'Choose a username' : `e.g. ${adminUsername}`
                      }
                      placeholderTextColor="#64748B"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </View>

                  <View style={styles.inputGroup}>
                    <Text style={styles.inputLabel}>Password</Text>
                    <TextInput
                      style={styles.textInput}
                      value={passwordInput}
                      onChangeText={setPasswordInput}
                      placeholder={authMode === 'login' ? 'Enter password' : 'Minimum 6 characters'}
                      placeholderTextColor="#64748B"
                      secureTextEntry
                      autoCapitalize="none"
                    />
                  </View>

                  {(authMode === 'register' || authMode === 'setup') && (
                    <View style={styles.inputGroup}>
                      <Text style={styles.inputLabel}>Confirm Password</Text>
                      <TextInput
                        style={styles.textInput}
                        value={confirmPasswordInput}
                        onChangeText={setConfirmPasswordInput}
                        placeholder="Re-enter password"
                        placeholderTextColor="#64748B"
                        secureTextEntry
                        autoCapitalize="none"
                      />
                    </View>
                  )}

                  {authError ? (
                    <View style={styles.errorBannerInline}>
                      <Text style={styles.errorText}>{authError}</Text>
                    </View>
                  ) : null}

                  <TouchableOpacity
                    style={styles.primaryButton}
                    activeOpacity={0.85}
                    disabled={authSubmitting}
                    onPress={handleAuthSubmit}
                  >
                    {authSubmitting ? (
                      <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                      <Text style={styles.primaryButtonText}>
                        {authMode === 'setup'
                          ? 'Initialize Admin & Enter'
                          : authMode === 'register'
                          ? 'Create Civilian Account'
                          : 'Sign In'}
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              )}

              <Text style={styles.authFootNote}>
                {authMode === 'register'
                  ? 'Self-registered accounts enter Civilian Driver Mode for live road warnings. Ranger Admin accounts are provisioned from the web Team panel.'
                  : 'Role-aware access: Rangers get field dispatch & clear controls; Civilians get live highway warnings.'}
              </Text>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  // ============================================================================
  // 2. DUAL-MODE ALERT CARD RENDERER (CIVILIAN vs ADMIN RANGER)
  // ============================================================================
  const renderAlertCard = ({ item }) => {
    const isActive = item.status === 'ACTIVE';
    const isCaution = item.status === 'CAUTION';
    const confidencePct = Math.round((item.confidence || 0) * 100);
    const isUpdating = resolvingId === item.id;
    const isDeleting = deletingId === item.id;
    const cautionRemSec = isCaution ? getCautionRemainingSec(item, nowMs) : 0;

    return (
      <View
        style={[
          styles.card,
          isActive && styles.cardActive,
          isCaution && styles.cardCaution,
        ]}
      >
        {item.image_url ? (
          <Image
            source={{ uri: item.image_url }}
            style={styles.cardImage}
            resizeMode="cover"
          />
        ) : (
          <View style={styles.imagePlaceholder}>
            <Text style={styles.imagePlaceholderText}>No Capture Image</Text>
          </View>
        )}

        <View style={styles.cardBody}>
          <View style={styles.cardHeaderRow}>
            <Text style={styles.speciesTitle}>{item.species}</Text>
            {isCaution ? (
              <View style={styles.cautionBadge}>
                <Text style={styles.cautionBadgeText}>
                  GO SLOW · {String(cautionRemSec).padStart(2, '0')}s
                </Text>
              </View>
            ) : (
              <Text
                style={[
                  styles.statusLabel,
                  isActive ? styles.statusActive : styles.statusResolved,
                ]}
              >
                {item.status}
              </Text>
            )}
          </View>

          {isActive ? (
            <Text style={styles.verifiedLine}>
              {isAdmin
                ? `Last verified ${formatRelativeTime(item.last_verified_at || item.created_at, nowMs)} · 20s re-check active`
                : `Wildlife currently near ${item.node_id} · Slow to 30 km/h and yield`}
            </Text>
          ) : null}

          {isCaution ? (
            <Text style={styles.cautionNoteLine}>
              Wildlife recently seen · Auto-clearing when 60s buffer finishes
            </Text>
          ) : null}

          <Text style={styles.metaLine}>
            {item.node_id} · {confidencePct}% match · {formatRelativeTime(item.created_at, nowMs)}
          </Text>
          <Text style={styles.coordLine}>
            {Number(item.latitude).toFixed(5)}, {Number(item.longitude).toFixed(5)}
          </Text>

          <View style={styles.actionRow}>
            <TouchableOpacity
              style={styles.navButton}
              activeOpacity={0.8}
              onPress={() => handleNavigateToNode(item.latitude, item.longitude, item.node_id)}
            >
              <Text style={styles.navButtonText}>
                {isAdmin ? 'Navigate to Node' : 'View on Maps'}
              </Text>
            </TouchableOpacity>

            {isAdmin && (isActive || isCaution) && (
              <TouchableOpacity
                style={styles.resolveButton}
                activeOpacity={0.8}
                disabled={isUpdating}
                onPress={() => handleMarkCleared(item.id)}
              >
                {isUpdating ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Text style={styles.resolveButtonText}>Mark Cleared</Text>
                )}
              </TouchableOpacity>
            )}

            {isAdmin && API_BASE_URL ? (
              <TouchableOpacity
                style={styles.deleteButton}
                activeOpacity={0.8}
                disabled={isDeleting}
                onPress={() => handleDeleteAlert(item)}
              >
                {isDeleting ? (
                  <ActivityIndicator size="small" color="#FCA5A5" />
                ) : (
                  <Text style={styles.deleteButtonText}>Delete</Text>
                )}
              </TouchableOpacity>
            ) : null}
          </View>
        </View>
      </View>
    );
  };

  // ============================================================================
  // 3. SIGNED-IN DUAL-MODE DASHBOARD
  // ============================================================================
  const activeCount = activeAlertsList.length;
  const cautionCount = cautionAlertsList.length;
  const topActiveAlert = activeAlertsList[0];
  const topCautionAlert = cautionAlertsList[0];
  const topCautionSec = topCautionAlert ? getCautionRemainingSec(topCautionAlert, nowMs) : 0;

  const evaluatedNodes = nodes.map((node) => ({
    node,
    offline: isNodeOffline(node, nowMs),
  }));
  const offlineNodes = evaluatedNodes.filter((entry) => entry.offline).map((entry) => entry.node);
  const onlineNodes = evaluatedNodes.filter((entry) => !entry.offline).map((entry) => entry.node);
  const hasOfflineNodes = offlineNodes.length > 0;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar barStyle="light-content" backgroundColor="#060B10" />

      <View style={styles.header}>
        <View style={styles.headerTopRow}>
          <View style={styles.flexOne}>
            <Text style={styles.brandTitle}>
              {isAdmin ? 'WildGuard Ranger' : 'WildGuard Driver'}
            </Text>
            <Text style={styles.brandSubtitle}>
              {authUser.name} · {activeCount} active · {cautionCount} GO SLOW
            </Text>
          </View>
          <TouchableOpacity style={styles.signOutBtn} onPress={handleSignOut}>
            <Text style={styles.signOutBtnText}>Sign Out</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.segmentWrap}>
          <TouchableOpacity
            style={[styles.segmentBtn, filterMode === 'ACTIVE' && styles.segmentBtnActive]}
            onPress={() => setFilterMode('ACTIVE')}
          >
            <Text
              style={[
                styles.segmentText,
                filterMode === 'ACTIVE' && styles.segmentTextActive,
              ]}
            >
              {isAdmin ? 'Live & Caution' : 'Active Warnings'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.segmentBtn, filterMode === 'ALL' && styles.segmentBtnActive]}
            onPress={() => setFilterMode('ALL')}
          >
            <Text
              style={[
                styles.segmentText,
                filterMode === 'ALL' && styles.segmentTextActive,
              ]}
            >
              All Sightings
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Live Node Health Status Banner (Fail-Safe Heartbeat Monitor) */}
      {nodes.length > 0 ? (
        <View
          style={[
            styles.nodeHealthBanner,
            hasOfflineNodes ? styles.nodeHealthOffline : styles.nodeHealthOnline,
          ]}
        >
          <View style={styles.nodeHealthHeaderRow}>
            <Text
              style={[
                styles.nodeHealthTitle,
                hasOfflineNodes ? styles.nodeHealthTitleOffline : styles.nodeHealthTitleOnline,
              ]}
            >
              {hasOfflineNodes
                ? `OFFLINE / CAUTION — ${offlineNodes.length} Camera Node${offlineNodes.length === 1 ? '' : 's'} Offline`
                : `ONLINE — ${onlineNodes.length} Roadside Camera Node${onlineNodes.length === 1 ? '' : 's'} Active`}
            </Text>
            <View
              style={[
                styles.nodeHealthBadge,
                hasOfflineNodes ? styles.nodeBadgeOffline : styles.nodeBadgeOnline,
              ]}
            >
              <Text
                style={[
                  styles.nodeHealthBadgeText,
                  hasOfflineNodes ? styles.nodeBadgeTextOffline : styles.nodeBadgeTextOnline,
                ]}
              >
                {hasOfflineNodes ? 'CAUTION' : 'ONLINE'}
              </Text>
            </View>
          </View>

          {evaluatedNodes.map(({ node, offline }) => {
            const rssi = typeof node.wifi_rssi === 'number' ? node.wifi_rssi : -60;
            const nodeLabel = isVirtualNode(node) ? `${node.id} (Virtual)` : node.id;
            const hasOverride = Boolean(node.override_enabled);
            const hasCustomLcd = Boolean(node.override_lcd_enabled);
            const hasOpenNodeAlert =
              node.road_state === 'ALERT' ||
              node.road_state === 'CAUTION' ||
              alerts.some(
                (a) =>
                  a.node_id === node.id &&
                  (a.status === 'ACTIVE' || a.status === 'CAUTION')
              );
            const isBusy = nodeActionId === node.id;

            return (
              <View key={String(node.id)} style={styles.nodeItemBlock}>
                <Text
                  style={[
                    styles.nodeHealthRowText,
                    offline ? styles.nodeHealthRowOffline : styles.nodeHealthRowOnline,
                  ]}
                >
                  {offline
                    ? `${nodeLabel} · OFFLINE / CAUTION · Last heartbeat ${formatRelativeTime(node.last_seen, nowMs)}`
                    : `${nodeLabel} · ONLINE · Wi-Fi ${rssi} dBm · ${formatRelativeTime(node.last_seen, nowMs)}`}
                </Text>

                {(hasOverride || hasCustomLcd) ? (
                  <View style={styles.nodeBadgeRow}>
                    {hasOverride ? (
                      <View style={styles.overrideBadge}>
                        <Text style={styles.overrideBadgeText}>MANUAL OVERRIDE ACTIVE</Text>
                      </View>
                    ) : null}
                    {hasCustomLcd ? (
                      <View style={styles.lcdBadge}>
                        <Text style={styles.lcdBadgeText}>CUSTOM LCD MESSAGE</Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {isAdmin && API_BASE_URL && (hasOpenNodeAlert || hasOverride || hasCustomLcd) ? (
                  <View style={styles.nodeAdminActionsRow}>
                    {hasOpenNodeAlert ? (
                      <TouchableOpacity
                        style={styles.nodeSafeBtn}
                        disabled={isBusy}
                        onPress={() => handleAdminClearNode(node.id)}
                      >
                        <Text style={styles.nodeSafeBtnText}>
                          {isBusy ? 'Resetting...' : 'Clear & Reset Road Safe'}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                    {(hasOverride || hasCustomLcd) ? (
                      <TouchableOpacity
                        style={styles.nodeAutoBtn}
                        disabled={isBusy}
                        onPress={() => handleReturnToAuto(node.id)}
                      >
                        <Text style={styles.nodeAutoBtnText}>Return to Auto</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Civilian Driver Mode: Prominent Highway Status & Safety Banner */}
      {!isAdmin && (
        <View
          style={[
            styles.driverBanner,
            activeCount > 0
              ? styles.driverBannerDanger
              : cautionCount > 0 || hasOfflineNodes
              ? styles.driverBannerCaution
              : styles.driverBannerSafe,
          ]}
        >
          <Text
            style={[
              styles.driverBannerTitle,
              activeCount > 0
                ? styles.driverTitleDanger
                : cautionCount > 0 || hasOfflineNodes
                ? styles.driverTitleCaution
                : styles.driverTitleSafe,
            ]}
          >
            {activeCount > 0
              ? `STOP — ${topActiveAlert?.species || 'Wildlife'} on Highway`
              : cautionCount > 0
              ? `GO SLOW — Clear in ${String(topCautionSec).padStart(2, '0')}s`
              : hasOfflineNodes
              ? 'CAUTION — Roadside Camera Offline'
              : 'CORRIDOR CLEAR — Road Safe'}
          </Text>
          <Text style={styles.driverBannerBody}>
            {activeCount > 0 || cautionCount > 0
              ? 'Reduce speed to 30 km/h, switch to low-beam headlights, and do not honk near wildlife.'
              : hasOfflineNodes
              ? 'Roadside camera heartbeat lost (>130s). Drive carefully and watch the forest shoulders.'
              : 'No active wildlife crossings reported along Bannerghatta–Bengaluru forest road.'}
          </Text>
        </View>
      )}

      {errorMsg ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{errorMsg}</Text>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="large" color="#10B981" />
          <Text style={styles.emptySubtitle}>Connecting to corridor telemetry...</Text>
        </View>
      ) : (
        <FlatList
          data={visibleAlerts}
          keyExtractor={(item) => String(item.id)}
          renderItem={renderAlertCard}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                fetchAlerts();
              }}
              tintColor="#10B981"
            />
          }
          ListEmptyComponent={
            <View style={styles.centerState}>
              <Text style={styles.emptyTitle}>
                {filterMode === 'ACTIVE' ? 'Corridor Clear' : 'No Logged Sightings'}
              </Text>
              <Text style={styles.emptySubtitle}>
                {filterMode === 'ACTIVE'
                  ? 'No active wildlife crossings detected right now.'
                  : 'Captured roadside alerts will appear here in real time.'}
              </Text>
            </View>
          }
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flexOne: {
    flex: 1,
  },
  safeArea: {
    flex: 1,
    backgroundColor: '#060B10',
  },
  authScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 20,
    gap: 20,
  },
  authBrandBlock: {
    gap: 8,
  },
  authEyebrow: {
    fontSize: 11,
    fontWeight: '700',
    color: '#10B981',
    letterSpacing: 1.2,
  },
  authTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: '#F8FAFC',
    letterSpacing: -0.4,
  },
  authSubtitle: {
    fontSize: 14,
    color: '#94A3B8',
    lineHeight: 20,
  },
  authCard: {
    backgroundColor: '#0C131C',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#1E293B',
    padding: 18,
    gap: 16,
  },
  authLoadingBox: {
    paddingVertical: 28,
    alignItems: 'center',
    gap: 10,
  },
  authHint: {
    fontSize: 13,
    color: '#94A3B8',
  },
  formGap: {
    gap: 14,
  },
  inputGroup: {
    gap: 6,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#CBD5E1',
  },
  textInput: {
    backgroundColor: '#060B10',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 15,
    color: '#F8FAFC',
  },
  primaryButton: {
    backgroundColor: '#059669',
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  authFootNote: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 18,
  },
  header: {
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
    gap: 12,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  brandTitle: {
    fontSize: 21,
    fontWeight: '700',
    color: '#F8FAFC',
    letterSpacing: -0.3,
  },
  brandSubtitle: {
    fontSize: 13,
    color: '#94A3B8',
    marginTop: 2,
  },
  signOutBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#0F172A',
  },
  signOutBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#CBD5E1',
  },
  segmentWrap: {
    flexDirection: 'row',
    backgroundColor: '#090F17',
    borderRadius: 10,
    padding: 4,
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 7,
    alignItems: 'center',
  },
  segmentBtnActive: {
    backgroundColor: '#1E293B',
  },
  segmentBtnEmerald: {
    backgroundColor: '#059669',
  },
  segmentText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#94A3B8',
  },
  segmentTextActive: {
    color: '#F8FAFC',
  },
  nodeHealthBanner: {
    marginHorizontal: 18,
    marginTop: 14,
    padding: 13,
    borderRadius: 12,
    borderWidth: 1,
    gap: 5,
  },
  nodeHealthOnline: {
    backgroundColor: 'rgba(16, 185, 129, 0.09)',
    borderColor: 'rgba(16, 185, 129, 0.35)',
  },
  nodeHealthOffline: {
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderColor: 'rgba(239, 68, 68, 0.5)',
  },
  nodeHealthHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  nodeHealthTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: '700',
  },
  nodeHealthTitleOnline: {
    color: '#6EE7B7',
  },
  nodeHealthTitleOffline: {
    color: '#FCD34D',
  },
  nodeHealthBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  nodeBadgeOnline: {
    backgroundColor: 'rgba(16, 185, 129, 0.18)',
    borderColor: 'rgba(16, 185, 129, 0.45)',
  },
  nodeBadgeOffline: {
    backgroundColor: 'rgba(220, 38, 38, 0.22)',
    borderColor: 'rgba(239, 68, 68, 0.5)',
  },
  nodeHealthBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  nodeBadgeTextOnline: {
    color: '#34D399',
  },
  nodeBadgeTextOffline: {
    color: '#FCA5A5',
  },
  nodeHealthRowText: {
    fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  nodeHealthRowOnline: {
    color: '#CBD5E1',
  },
  nodeHealthRowOffline: {
    color: '#FDE68A',
  },
  nodeItemBlock: {
    gap: 5,
    marginTop: 4,
  },
  nodeBadgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  overrideBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
    backgroundColor: 'rgba(245, 158, 11, 0.16)',
  },
  overrideBadgeText: {
    fontSize: 9,
    fontWeight: '700',
    color: '#FCD34D',
    letterSpacing: 0.4,
  },
  lcdBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.5)',
    backgroundColor: 'rgba(56, 189, 248, 0.14)',
  },
  lcdBadgeText: {
    fontSize: 9,
    fontWeight: '700',
    color: '#7DD3FC',
    letterSpacing: 0.4,
  },
  nodeAdminActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  nodeSafeBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 7,
    backgroundColor: '#059669',
  },
  nodeSafeBtnText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  nodeAutoBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: '#475569',
    backgroundColor: '#0F172A',
  },
  nodeAutoBtnText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  driverBanner: {
    marginHorizontal: 18,
    marginTop: 12,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    gap: 4,
  },
  driverBannerDanger: {
    backgroundColor: 'rgba(220, 38, 38, 0.14)',
    borderColor: 'rgba(239, 68, 68, 0.5)',
  },
  driverBannerCaution: {
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  driverBannerSafe: {
    backgroundColor: 'rgba(16, 185, 129, 0.12)',
    borderColor: 'rgba(16, 185, 129, 0.35)',
  },
  driverBannerTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  driverTitleDanger: {
    color: '#FCA5A5',
  },
  driverTitleCaution: {
    color: '#FCD34D',
  },
  driverTitleSafe: {
    color: '#6EE7B7',
  },
  driverBannerBody: {
    fontSize: 12,
    color: '#CBD5E1',
    lineHeight: 17,
  },
  errorBanner: {
    marginHorizontal: 18,
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    backgroundColor: 'rgba(220, 38, 38, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(220, 38, 38, 0.4)',
  },
  errorBannerInline: {
    padding: 11,
    borderRadius: 9,
    backgroundColor: 'rgba(220, 38, 38, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(220, 38, 38, 0.4)',
  },
  errorText: {
    color: '#FCA5A5',
    fontSize: 13,
  },
  listContent: {
    padding: 18,
    gap: 16,
    flexGrow: 1,
  },
  card: {
    backgroundColor: '#0C131C',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#1E293B',
    overflow: 'hidden',
  },
  cardActive: {
    borderColor: 'rgba(239, 68, 68, 0.55)',
  },
  cardCaution: {
    borderColor: 'rgba(245, 158, 11, 0.65)',
  },
  cautionBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: 'rgba(245, 158, 11, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  cautionBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FBBF24',
    letterSpacing: 0.4,
  },
  verifiedLine: {
    fontSize: 12,
    color: '#FCA5A5',
    fontWeight: '500',
  },
  cautionNoteLine: {
    fontSize: 12,
    color: '#FCD34D',
    fontWeight: '500',
  },
  cardImage: {
    width: '100%',
    height: 190,
    backgroundColor: '#0F172A',
  },
  imagePlaceholder: {
    width: '100%',
    height: 130,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  imagePlaceholderText: {
    color: '#64748B',
    fontSize: 13,
  },
  cardBody: {
    padding: 16,
    gap: 6,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  speciesTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  statusLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  statusActive: {
    color: '#F87171',
  },
  statusResolved: {
    color: '#34D399',
  },
  metaLine: {
    fontSize: 13,
    color: '#CBD5E1',
  },
  coordLine: {
    fontSize: 12,
    color: '#64748B',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  navButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 9,
    backgroundColor: '#1E293B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  navButtonText: {
    color: '#F1F5F9',
    fontSize: 13,
    fontWeight: '600',
  },
  resolveButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 9,
    backgroundColor: '#059669',
    alignItems: 'center',
    justifyContent: 'center',
  },
  resolveButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  deleteButton: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 9,
    backgroundColor: 'rgba(220, 38, 38, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.4)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteButtonText: {
    color: '#FCA5A5',
    fontSize: 13,
    fontWeight: '600',
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 64,
    paddingHorizontal: 24,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  emptySubtitle: {
    fontSize: 14,
    color: '#94A3B8',
    textAlign: 'center',
  },
});
