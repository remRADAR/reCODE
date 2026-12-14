/**
 * M0.7.2 — GATT service/characteristic panel for the Device Center.
 *
 * Renders exactly what `gattDeviceView` produced. It holds no state of its own
 * and makes no claim the view model did not make:
 *
 *  - A device that was never enumerated shows a "not enumerated" notice and no
 *    service rows.
 *  - A characteristic shows the properties the platform reported, and each
 *    operation is either available or visibly unavailable with its reason.
 *  - Nothing is rendered for a device that does not exist.
 */
import { Pressable, Text, View } from "react-native";

import type { GattDeviceView, OperationView } from "@/shared/device/gatt-view";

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

const STATE_COLOR: Record<GattDeviceView["state"], string> = {
  enumerated: palette.good,
  "not-enumerated": palette.warn,
  unavailable: palette.dim,
};

const STATE_LABEL: Record<GattDeviceView["state"], string> = {
  enumerated: "Enumerated",
  "not-enumerated": "Not enumerated",
  unavailable: "Unavailable",
};

export type GattPanelProps = {
  view: GattDeviceView;
  /** Called when the user taps an available operation. Never called for an unavailable one. */
  onExecute?: (input: { serviceUuid: string; characteristicUuid: string; operation: OperationView["operation"] }) => void;
  /** True while an operation is in flight, so the panel can disable its actions. */
  busy?: boolean;
};

export function GattPanel({ view, onExecute, busy = false }: GattPanelProps) {
  return (
    <View style={{ marginTop: 12, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: STATE_COLOR[view.state] }} />
        <Text style={{ color: STATE_COLOR[view.state], fontSize: 11, fontWeight: "700" }}>
          {STATE_LABEL[view.state]}
        </Text>
        {view.state === "enumerated" ? (
          <Text style={{ color: palette.dim, fontSize: 10 }}>
            {view.services.length} service(s) · {view.characteristicCount} characteristic(s)
          </Text>
        ) : null}
      </View>

      <Text style={{ color: palette.muted, fontSize: 11, lineHeight: 17 }}>{view.stateDetail}</Text>

      {view.state !== "enumerated" ? null : (
        <View style={{ gap: 8 }}>
          {view.services.map((service) => (
            <View
              key={service.uuid}
              style={{
                backgroundColor: palette.panel2,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: palette.line,
                padding: 10,
                gap: 8,
              }}
            >
              <Text style={{ color: palette.ink, fontSize: 11, fontWeight: "700" }}>{service.uuid}</Text>

              {service.characteristicsUnknown ? (
                <Text style={{ color: palette.warn, fontSize: 10, lineHeight: 15 }}>
                  This service was discovered by a build that did not record characteristic properties, so no
                  operation can be planned against it.
                </Text>
              ) : service.characteristics.length === 0 ? (
                <Text style={{ color: palette.dim, fontSize: 10 }}>No characteristics were reported.</Text>
              ) : (
                service.characteristics.map((characteristic) => (
                  <View key={characteristic.uuid} style={{ gap: 5 }}>
                    <Text style={{ color: palette.muted, fontSize: 10 }}>{characteristic.uuid}</Text>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                      {characteristic.hasNoProperties ? (
                        <Text style={{ color: palette.dim, fontSize: 9 }}>no properties reported</Text>
                      ) : (
                        characteristic.properties.map((property) => (
                          <View
                            key={property}
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 2,
                              borderRadius: 999,
                              borderWidth: 1,
                              borderColor: palette.line,
                            }}
                          >
                            <Text style={{ color: palette.dim, fontSize: 9 }}>{property}</Text>
                          </View>
                        ))
                      )}
                    </View>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {characteristic.operations.map((operation) => (
                        <Pressable
                          key={operation.operation}
                          disabled={!operation.available || busy || !onExecute}
                          onPress={() =>
                            onExecute?.({
                              serviceUuid: service.uuid,
                              characteristicUuid: characteristic.uuid,
                              operation: operation.operation,
                            })
                          }
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: operation.available ? palette.accent : palette.line,
                            opacity: operation.available && !busy ? 1 : 0.4,
                          }}
                        >
                          <Text
                            style={{
                              color: operation.available ? palette.accent : palette.dim,
                              fontSize: 9,
                              fontWeight: "600",
                            }}
                          >
                            {operation.available ? operation.operation : `${operation.operation} · unavailable`}
                          </Text>
                        </Pressable>
                      ))}
                    </View>

                    {/* The reason is shown inline, not hidden behind a tooltip: an
                        unavailable operation must be visibly explained. */}
                    {characteristic.operations
                      .filter((operation) => !operation.available && operation.reason)
                      .slice(0, 1)
                      .map((operation) => (
                        <Text key={`${operation.operation}-reason`} style={{ color: palette.dim, fontSize: 9, lineHeight: 14 }}>
                          {operation.reason}
                        </Text>
                      ))}
                  </View>
                ))
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
