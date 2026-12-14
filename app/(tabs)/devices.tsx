/**
 * M0.7 — Device Center.
 *
 * The UI foundation for the device capability platform. It renders only what the
 * service actually reports:
 *
 *  - Adapter availability comes from a real platform probe.
 *  - The device list comes from the registry, which only holds devices an adapter
 *    actually returned.
 *  - An adapter that is unavailable or unimplemented is shown as unavailable, with
 *    the reason, and its discover action is disabled.
 *
 * There is no placeholder device, no skeleton "connected" row and no optimistic
 * success anywhere in this file.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";

import { ScreenContainer } from "@/components/screen-container";
import { GattPanel } from "@/components/device/gatt-panel";
import {
  DeviceService,
  gattDeviceView,
  type AdapterId,
  type AdapterStatus,
  type DeviceProfile,
  type DiscoverySummary,
} from "@/shared/device";

const palette = {
  ink: "#f5f7fa",
  muted: "#a8b2c1",
  dim: "#6b7787",
  panel: "#111827",
  panel2: "#1c2635",
  line: "#2f3b4d",
  accent: "#7dd3fc",
  good: "#86efac",
  warn: "#fcd34d",
  bad: "#fca5a5",
};

const ADAPTER_LABELS: Record<AdapterId, string> = {
  bluetooth: "Bluetooth",
  "usb-adb": "USB / ADB",
  infrared: "Infrared",
  browser: "Browser runtime",
};

function statusColor(status: AdapterStatus): string {
  if (status.available && status.implemented) return palette.good;
  if (status.available) return palette.warn;
  return palette.dim;
}

function statusLabel(status: AdapterStatus): string {
  if (status.available && status.implemented) return "Available";
  if (status.available) return "Hardware present · not implemented";
  if (status.reason === "PLATFORM_UNSUPPORTED") return "Unsupported on this platform";
  if (status.reason === "HARDWARE_ABSENT") return "No hardware";
  if (status.reason === "M0_7_NOT_IMPLEMENTED") return "Not implemented in M0.7";
  return "Unavailable";
}

function connectionColor(state: DeviceProfile["connectionState"]): string {
  if (state === "connected") return palette.good;
  if (state === "error") return palette.bad;
  if (state === "discovering" || state === "connecting") return palette.warn;
  return palette.muted;
}

export default function DeviceCenterScreen() {
  const service = useMemo(() => new DeviceService(), []);
  const [statuses, setStatuses] = useState<AdapterStatus[]>([]);
  const [devices, setDevices] = useState<DeviceProfile[]>([]);
  const [busy, setBusy] = useState<AdapterId | null>(null);
  const [summaries, setSummaries] = useState<DiscoverySummary[]>([]);
  const [probing, setProbing] = useState(true);
  const [diagnostics, setDiagnostics] = useState<{ adapter: AdapterId; notes: string[] } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [executing, setExecuting] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{ deviceId: string; text: string; ok: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void service.adapterStatuses().then((next) => {
      if (cancelled) return;
      setStatuses(next);
      setDevices(service.registry.list());
      setProbing(false);
    });
    return () => {
      cancelled = true;
    };
  }, [service]);

  const runDiscovery = useCallback(
    async (adapterId: AdapterId) => {
      setBusy(adapterId);
      try {
        const summary = await service.discover(adapterId);
        setSummaries((current) => [summary, ...current.filter((item) => item.adapter !== adapterId)]);
        setDevices(service.registry.list());
      } finally {
        setBusy(null);
      }
    },
    [service],
  );

  const openDiagnostics = useCallback(
    async (adapterId: AdapterId) => {
      const adapter = service.adapter(adapterId);
      if (!adapter) return;
      const result = await adapter.diagnostics();
      setDiagnostics({ adapter: adapterId, notes: result.notes });
    },
    [service],
  );

  const connected = devices.filter((device) => device.connectionState === "connected");

  const bluetoothReady = statuses.some(
    (status) => status.adapter === "bluetooth" && status.available && status.implemented,
  );

  const runGatt = useCallback(
    async (deviceId: string, input: { serviceUuid: string; characteristicUuid: string; operation: "read" | "write" | "subscribe" | "unsubscribe" }) => {
      setExecuting(`${deviceId}:${input.characteristicUuid}:${input.operation}`);
      try {
        const report = await service.executeGatt({
          deviceId,
          operation: input.operation,
          serviceUuid: input.serviceUuid,
          characteristicUuid: input.characteristicUuid,
        });
        // The state comes from the command lifecycle, never from the fact that a
        // button was pressed. `verified` is the only success.
        const state = report.execution.state;
        const detail = report.execution.error?.message ?? report.outcome?.detail ?? "";
        setLastResult({
          deviceId,
          ok: state === "verified",
          text: `${input.operation} → ${state}${detail ? ` · ${detail}` : ""}`,
        });
      } finally {
        setExecuting(null);
      }
    },
    [service],
  );

  return (
    <ScreenContainer className="flex-1" containerClassName="bg-[#080a09]">
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 48, gap: 20 }}>
        <View style={{ gap: 6 }}>
          <Text style={{ color: palette.ink, fontSize: 26, fontWeight: "700" }}>Device Center</Text>
          <Text style={{ color: palette.muted, fontSize: 13, lineHeight: 19 }}>
            Capability platform foundation. Adapters report what this build can actually do — nothing here is simulated.
          </Text>
        </View>

        {/* Summary strip */}
        <View style={{ flexDirection: "row", gap: 10 }}>
          <SummaryTile label="Discovered" value={String(devices.length)} />
          <SummaryTile label="Connected" value={String(connected.length)} />
          <SummaryTile
            label="Adapters ready"
            value={`${statuses.filter((status) => status.available && status.implemented).length}/${statuses.length || 4}`}
          />
        </View>

        {/* Adapters */}
        <View style={{ gap: 10 }}>
          <Text style={sectionTitle}>Adapter boundaries</Text>
          {probing && statuses.length === 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12 }}>
              <ActivityIndicator color={palette.accent} />
              <Text style={{ color: palette.muted, fontSize: 13 }}>Probing platform capabilities…</Text>
            </View>
          ) : (
            statuses.map((status) => {
              const summary = summaries.find((item) => item.adapter === status.adapter);
              const canDiscover = status.available && status.implemented;
              return (
                <View key={status.adapter} style={card}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: palette.ink, fontSize: 15, fontWeight: "600" }}>
                        {ADAPTER_LABELS[status.adapter]}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: statusColor(status) }} />
                        <Text style={{ color: statusColor(status), fontSize: 12, fontWeight: "600" }}>{statusLabel(status)}</Text>
                      </View>
                    </View>
                    <Pressable
                      onPress={() => void runDiscovery(status.adapter)}
                      disabled={!canDiscover || busy !== null}
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: canDiscover ? palette.accent : palette.line,
                        opacity: canDiscover && busy === null ? 1 : 0.45,
                      }}
                    >
                      {busy === status.adapter ? (
                        <ActivityIndicator size="small" color={palette.accent} />
                      ) : (
                        <Text style={{ color: canDiscover ? palette.accent : palette.dim, fontSize: 12, fontWeight: "600" }}>
                          {canDiscover ? "Discover" : "Unavailable"}
                        </Text>
                      )}
                    </Pressable>
                  </View>

                  <Text style={{ color: palette.muted, fontSize: 12, lineHeight: 18, marginTop: 10 }}>{status.detail}</Text>

                  {status.permissions.length > 0 ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                      {status.permissions.map((permission) => (
                        <View key={permission.id} style={chip(permission.status === "granted" ? palette.good : palette.dim)}>
                          <Text style={{ color: permission.status === "granted" ? palette.good : palette.muted, fontSize: 10 }}>
                            {permission.id.replace("android.permission.", "").replace("ios.", "")} · {permission.status}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}

                  {summary ? (
                    <Text style={{ color: summary.error ? palette.warn : palette.muted, fontSize: 11, marginTop: 10 }}>
                      {summary.error
                        ? `Discovery did not run: ${summary.error}`
                        : `Found ${summary.discovered} · registered ${summary.registered} · duplicates ${summary.duplicates}`}
                    </Text>
                  ) : null}

                  <Pressable onPress={() => void openDiagnostics(status.adapter)} style={{ marginTop: 10 }}>
                    <Text style={{ color: palette.accent, fontSize: 11, fontWeight: "600" }}>Diagnostics →</Text>
                  </Pressable>

                  {diagnostics?.adapter === status.adapter ? (
                    <View style={{ marginTop: 8, gap: 4, borderTopWidth: 1, borderTopColor: palette.line, paddingTop: 8 }}>
                      {diagnostics.notes.map((note, index) => (
                        <Text key={index} style={{ color: palette.dim, fontSize: 11, lineHeight: 16 }}>
                          • {note}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {/* Devices */}
        <View style={{ gap: 10 }}>
          <Text style={sectionTitle}>Devices</Text>
          {devices.length === 0 ? (
            <View style={[card, { alignItems: "center", paddingVertical: 28, gap: 8 }]}>
              <Text style={{ color: palette.muted, fontSize: 13, fontWeight: "600" }}>No devices discovered</Text>
              <Text style={{ color: palette.dim, fontSize: 12, textAlign: "center", lineHeight: 18 }}>
                No adapter in this build can enumerate hardware yet. Devices will appear here only after a real
                protocol discovery returns them.
              </Text>
            </View>
          ) : (
            devices.map((device) => (
              <DeviceCard
                key={device.deviceId}
                device={device}
                adapterAvailable={bluetoothReady}
                expanded={expanded === device.deviceId}
                onToggle={() => setExpanded(expanded === device.deviceId ? null : device.deviceId)}
                executing={executing}
                lastResult={lastResult?.deviceId === device.deviceId ? lastResult : null}
                onExecute={(input) => void runGatt(device.deviceId, input)}
              />
            ))
          )}
        </View>

        <View style={{ gap: 6, borderTopWidth: 1, borderTopColor: palette.line, paddingTop: 14 }}>
          <Text style={{ color: palette.dim, fontSize: 11, lineHeight: 17 }}>
            M0.7 establishes contracts, adapter boundaries and the command lifecycle. Bluetooth, USB/ADB, infrared and
            browser transports are registered but not implemented; every command in the catalogue reports
            {" "}<Text style={{ color: palette.muted }}>unsupported</Text> until a later milestone implements it.
          </Text>
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

function DeviceCard({
  device,
  adapterAvailable,
  expanded,
  onToggle,
  executing,
  lastResult,
  onExecute,
}: {
  device: DeviceProfile;
  adapterAvailable: boolean;
  expanded: boolean;
  onToggle: () => void;
  executing: string | null;
  lastResult: { text: string; ok: boolean } | null;
  onExecute: (input: { serviceUuid: string; characteristicUuid: string; operation: "read" | "write" | "subscribe" | "unsubscribe" }) => void;
}) {
  const view = gattDeviceView(device, adapterAvailable);
  return (
    <View style={card}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: palette.ink, fontSize: 15, fontWeight: "600" }}>{device.name ?? "Unnamed device"}</Text>
          <Text style={{ color: palette.dim, fontSize: 11 }}>
            {device.manufacturer ?? "Unknown manufacturer"} · {device.category} · {device.connectionType}
          </Text>
        </View>
        <View style={chip(connectionColor(device.connectionState))}>
          <Text style={{ color: connectionColor(device.connectionState), fontSize: 10, fontWeight: "600" }}>
            {device.connectionState}
          </Text>
        </View>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
        <View style={chip(palette.muted)}>
          <Text style={{ color: palette.muted, fontSize: 10 }}>{device.adapter}</Text>
        </View>
        <View style={chip(device.verification === "verified" ? palette.good : palette.dim)}>
          <Text style={{ color: device.verification === "verified" ? palette.good : palette.muted, fontSize: 10 }}>
            {device.verification}
          </Text>
        </View>
        <View style={chip(palette.muted)}>
          <Text style={{ color: palette.muted, fontSize: 10 }}>
            {device.capabilities.length} capabilit{device.capabilities.length === 1 ? "y" : "ies"}
          </Text>
        </View>
        <View style={chip(palette.muted)}>
          <Text style={{ color: palette.muted, fontSize: 10 }}>{device.services.length} services</Text>
        </View>
      </View>

      {device.capabilities.length > 0 ? (
        <View style={{ marginTop: 10, gap: 4 }}>
          {device.capabilities.map((capability) => (
            <View key={capability.id} style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: palette.muted, fontSize: 11, flex: 1 }}>{capability.id}</Text>
              <Text style={{ color: capability.destructive ? palette.warn : palette.dim, fontSize: 10 }}>
                {capability.provenance}
              </Text>
            </View>
          ))}
        </View>
      ) : (
        <Text style={{ color: palette.dim, fontSize: 11, marginTop: 10 }}>
          No capabilities registered. A capability is only added from protocol discovery, a verified profile or an
          explicit user confirmation.
        </Text>
      )}

      <Text style={{ color: palette.dim, fontSize: 10, marginTop: 10 }}>
        {device.lastDiscoveredAt ? `Last discovered ${new Date(device.lastDiscoveredAt).toLocaleString()}` : "Never discovered"}
      </Text>

      {view ? (
        <Pressable onPress={onToggle} style={{ marginTop: 10 }}>
          <Text style={{ color: palette.accent, fontSize: 11, fontWeight: "600" }}>
            {expanded ? "Hide GATT services" : "Show GATT services"} →
          </Text>
        </Pressable>
      ) : null}

      {expanded && view ? (
        <GattPanel
          view={view}
          busy={executing !== null}
          onExecute={onExecute}
        />
      ) : null}

      {lastResult ? (
        <Text style={{ color: lastResult.ok ? palette.good : palette.warn, fontSize: 10, marginTop: 8, lineHeight: 15 }}>
          {lastResult.text}
        </Text>
      ) : null}
    </View>
  );
}

function SummaryTile({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: palette.panel, borderRadius: 12, borderWidth: 1, borderColor: palette.line, padding: 12, gap: 4 }}>
      <Text style={{ color: palette.ink, fontSize: 20, fontWeight: "700" }}>{value}</Text>
      <Text style={{ color: palette.dim, fontSize: 10, textTransform: "uppercase", letterSpacing: 0.6 }}>{label}</Text>
    </View>
  );
}

const card = {
  backgroundColor: palette.panel,
  borderRadius: 14,
  borderWidth: 1,
  borderColor: palette.line,
  padding: 14,
} as const;

const sectionTitle = { color: palette.ink, fontSize: 13, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.8 } as const;

function chip(color: string) {
  return {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: color,
    backgroundColor: palette.panel2,
  } as const;
}
