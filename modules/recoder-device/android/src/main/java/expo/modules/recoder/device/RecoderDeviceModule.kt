package expo.modules.recoder.device

import android.content.Context
import android.content.pm.PackageManager
import android.hardware.ConsumerIrManager
import android.hardware.usb.UsbManager
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * M0.7 — RecoderDevice native adapter boundary (Android).
 *
 * This module reports what the platform actually exposes. It deliberately does not
 * implement any protocol: `implemented` is false for every adapter, so the
 * JavaScript layer returns an explicit unsupported result instead of a simulated
 * success.
 *
 * Security posture:
 *  - No permission is requested implicitly; `requestPermissions` only reports the
 *    current grant state, because runtime permission dialogs must be driven by the
 *    Activity, not by a background module call.
 *  - No ADB authorization is attempted. A device that has not authorized this host
 *    is reported as unauthorized; there is no bypass path in this file.
 *  - No device identifiers are logged.
 */
class RecoderDeviceModule : Module() {

  private val context: Context?
    get() = appContext.reactContext

  override fun definition() = ModuleDefinition {
    Name("RecoderDevice")

    AsyncFunction("getAdapterStatus") { input: Map<String, Any> ->
      val adapter = input["adapter"] as? String ?: "unknown"
      adapterStatus(adapter)
    }

    AsyncFunction("requestPermissions") { input: Map<String, Any> ->
      val permissions = (input["permissions"] as? List<*>)?.mapNotNull { it as? String } ?: emptyList()
      permissions.map { permission -> permissionReport(permission) }
    }

    AsyncFunction("discover") { input: Map<String, Any> ->
      // No protocol implementation exists in M0.7. Returning an empty list is the
      // honest answer; the JS layer never calls this because `implemented` is false.
      val adapter = input["adapter"] as? String ?: "unknown"
      val status = adapterStatus(adapter)
      if (status["implemented"] == true) {
        emptyList<Map<String, Any>>()
      } else {
        emptyList<Map<String, Any>>()
      }
    }

    /**
     * M0.7.1 — real GATT discovery.
     *
     * Delegates to [GattDiscovery], which performs an actual BLE scan and
     * service enumeration. The result is the raw observation payload; the
     * capability mapping happens in `shared/device/gatt.ts`.
     *
     * Expo runs `AsyncFunction` bodies on a background queue, which is required
     * here: the scan blocks on a latch for up to the caller's timeout.
     */
    AsyncFunction("discoverGatt") { input: Map<String, Any> ->
      val ctx = context
        ?: return@AsyncFunction mapOf<String, Any?>(
          "status" to "unsupported",
          "detail" to "React context is unavailable, so Bluetooth cannot be probed.",
          "devices" to emptyList<Map<String, Any?>>(),
          "elapsedMs" to 0
        )
      val timeoutMs = (input["timeoutMs"] as? Number)?.toLong() ?: 8_000L
      val enumerateServices = input["enumerateServices"] as? Boolean ?: true
      GattDiscovery(ctx).discover(timeoutMs, enumerateServices)
    }

    /**
     * M0.7.2 — execute one GATT operation.
     *
     * Delegates to [GattCommand], which performs a real read, write or
     * subscription against a characteristic M0.7.1 discovered. The result is the
     * raw outcome payload; the mapping onto the command lifecycle happens in
     * `shared/device/gatt-command.ts`.
     *
     * Expo runs `AsyncFunction` bodies on a background queue, which is required
     * here: the operation blocks on a latch for up to the caller's timeout.
     */
    AsyncFunction("executeGatt") { input: Map<String, Any> ->
      val ctx = context
        ?: return@AsyncFunction mapOf<String, Any?>(
          "status" to "unsupported",
          "detail" to "React context is unavailable, so no GATT operation can run.",
          "value" to null,
          "acknowledged" to false,
          "evidence" to null,
          "elapsedMs" to 0
        )
      val operation = input["operation"] as? String ?: "read"
      val address = input["address"] as? String ?: ""
      val serviceUuid = input["serviceUuid"] as? String ?: ""
      val characteristicUuid = input["characteristicUuid"] as? String ?: ""
      val value = input["value"] as? String
      val timeoutMs = (input["timeoutMs"] as? Number)?.toLong() ?: 10_000L
      GattCommand(ctx).execute(operation, address, serviceUuid, characteristicUuid, value, timeoutMs)
    }

    AsyncFunction("connect") { input: Map<String, Any> ->
      // The lambda must have a concrete inferred return type. A bare `throw`
      // as the last expression infers `Nothing`, which the Expo Modules
      // reified return-type machinery rejects:
      //   Cannot use 'Nothing' as reified type parameter.
      // Delegating to a helper with an explicit `Map<String, Any>` return type
      // keeps the lambda's type concrete while still failing loudly.
      val deviceId = input["deviceId"] as? String ?: "unknown"
      unsupportedConnect(deviceId)
    }

    AsyncFunction("disconnect") { input: Map<String, Any> ->
      // Idempotent no-op: there is nothing to disconnect in M0.7.
      Unit
    }

    AsyncFunction("getDiagnostics") { input: Map<String, Any> ->
      val adapter = input["adapter"] as? String ?: "unknown"
      mapOf(
        "counters" to mapOf(
          "discoverCalls" to 0,
          "connectCalls" to 0,
          "protocolFrames" to 0
        ),
        "notes" to listOf(
          "Adapter '$adapter' is registered as a boundary only; no protocol is implemented in M0.7.",
          "Android SDK ${Build.VERSION.SDK_INT}."
        )
      )
    }
  }

  private fun adapterStatus(adapter: String): Map<String, Any> {
    val ctx = context
    if (ctx == null) {
      return status(adapter, available = false, implemented = false, reason = "ADAPTER_UNAVAILABLE",
        detail = "React context is unavailable, so the platform cannot be probed.")
    }
    val pm = ctx.packageManager
    return when (adapter) {
      "bluetooth" -> {
        val hasBle = pm.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
        val hasClassic = pm.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH)
        val present = hasBle || hasClassic
        status(
          adapter,
          available = present,
          // M0.7.1 implements GATT discovery only. Command execution (read,
          // write, subscribe) is still unimplemented, which the catalogue
          // enforces independently.
          implemented = present && hasBle,
          reason = if (present) null else "HARDWARE_ABSENT",
          detail = if (present)
            "Bluetooth hardware is present (LE=$hasBle, classic=$hasClassic). GATT discovery is implemented; GATT command execution is not."
          else "This device reports no Bluetooth hardware.",
          permissions = listOf(
            permissionReport("android.permission.BLUETOOTH_SCAN"),
            permissionReport("android.permission.BLUETOOTH_CONNECT")
          )
        )
      }
      "usb-adb" -> {
        val hasUsbHost = pm.hasSystemFeature(PackageManager.FEATURE_USB_HOST)
        val usbManager = ctx.getSystemService(Context.USB_SERVICE) as? UsbManager
        val present = hasUsbHost && usbManager != null
        status(
          adapter,
          available = present,
          implemented = false,
          reason = if (present) "M0_7_NOT_IMPLEMENTED" else "HARDWARE_ABSENT",
          detail = if (present)
            "USB host mode is available. ADB and Fastboot transports are not implemented in M0.7, and debugging authorization is never bypassed."
          else "This device does not expose USB host mode.",
          permissions = listOf(permissionReport("android.permission.USB_PERMISSION"))
        )
      }
      "infrared" -> {
        val ir = ctx.getSystemService(Context.CONSUMER_IR_SERVICE) as? ConsumerIrManager
        val present = ir != null && ir.hasIrEmitter()
        status(
          adapter,
          available = present,
          implemented = false,
          reason = if (present) "M0_7_NOT_IMPLEMENTED" else "HARDWARE_ABSENT",
          detail = if (present)
            "An infrared emitter is present. No IR code database or encoder is implemented in M0.7."
          else "This device reports no infrared emitter."
        )
      }
      "browser" -> status(
        adapter,
        available = false,
        implemented = false,
        reason = "M0_7_NOT_IMPLEMENTED",
        detail = "The browser extension host is scheduled for a later milestone."
      )
      else -> status(adapter, available = false, implemented = false, reason = "ADAPTER_UNAVAILABLE",
        detail = "Unknown adapter '$adapter'.")
    }
  }

  /**
   * Fails a connect attempt with an explicit, non-`Nothing` return type.
   *
   * M0.7 ships no transport, so connecting must fail loudly rather than
   * pretend to succeed. The declared return type keeps the calling
   * AsyncFunction lambda's inferred type concrete.
   */
  private fun unsupportedConnect(deviceId: String): Map<String, Any> {
    throw IllegalStateException(
      "No device adapter is implemented in M0.7 (device '$deviceId')."
    )
  }

  private fun permissionReport(permission: String): Map<String, Any> {
    val ctx = context ?: return mapOf("id" to permission, "status" to "unsupported", "detail" to "No context")
    val granted = ctx.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    return mapOf(
      "id" to permission,
      "status" to if (granted) "granted" else "denied"
    )
  }

  private fun status(
    adapter: String,
    available: Boolean,
    implemented: Boolean,
    reason: String?,
    detail: String,
    permissions: List<Map<String, Any>> = emptyList()
  ): Map<String, Any> = mapOf(
    "adapter" to adapter,
    "platform" to "android",
    "available" to available,
    "implemented" to implemented,
    "reason" to (reason ?: ""),
    "detail" to detail,
    "permissions" to permissions
  )
}
