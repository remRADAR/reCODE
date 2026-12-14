package expo.modules.recoder.device

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * M0.7.2 — Android GATT command execution.
 *
 * Executes read, write and subscribe against a characteristic that M0.7.1
 * already discovered. Everything it reports is what the platform actually said;
 * nothing is synthesised.
 *
 * Security posture:
 *  - Every entry point re-checks the runtime permission. A missing grant returns
 *    `permission-denied`, never a silent no-op.
 *  - The operation is bounded by the caller's timeout and the GATT client is
 *    always closed, so a peripheral that never answers cannot leak a connection.
 *  - No pairing, no bonding, no descriptor write beyond the CCCD that a
 *    subscribe legitimately requires.
 *  - The raw address is used only to open the connection; it is never logged.
 *  - A call that returns without the platform acknowledging the operation is
 *    reported as `acknowledged = false`, which the JS layer turns into a
 *    failure. There is no path here that reports success without evidence.
 */
internal class GattCommand(private val context: Context) {

  private val bluetoothManager: BluetoothManager? =
    context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager

  /** Client Characteristic Configuration Descriptor — required to enable notifications. */
  private val cccdUuid: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

  fun hasConnectPermission(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
    } else {
      true
    }
  }

  /**
   * Execute one operation and return the raw outcome payload.
   *
   * The returned map is deliberately untyped because it crosses the Expo bridge;
   * `shared/device/gatt-command.ts` validates it on the other side.
   */
  @SuppressLint("MissingPermission") // Guarded by hasConnectPermission() below.
  fun execute(
    operation: String,
    address: String,
    serviceUuid: String,
    characteristicUuid: String,
    value: String?,
    timeoutMs: Long
  ): Map<String, Any?> {
    val startedAt = System.currentTimeMillis()

    val adapter = bluetoothManager?.adapter
      ?: return outcome("unsupported", "This device exposes no Bluetooth adapter.", startedAt)
    if (!adapter.isEnabled) {
      return outcome("connection-lost", "Bluetooth is turned off.", startedAt)
    }
    if (!hasConnectPermission()) {
      return outcome(
        "permission-denied",
        "BLUETOOTH_CONNECT must be granted before a GATT operation can run.",
        startedAt
      )
    }

    val device = try {
      adapter.getRemoteDevice(address)
    } catch (error: IllegalArgumentException) {
      return outcome("failed", "The transport address is not a valid Bluetooth address.", startedAt)
    }

    val serviceId = parseUuid(serviceUuid)
      ?: return outcome("failed", "The service identifier is not a valid UUID.", startedAt)
    val characteristicId = parseUuid(characteristicUuid)
      ?: return outcome("failed", "The characteristic identifier is not a valid UUID.", startedAt)

    val bounded = timeoutMs.coerceIn(1_000L, 30_000L)
    val latch = CountDownLatch(1)
    val settled = AtomicBoolean(false)
    val handler = Handler(Looper.getMainLooper())

    var gatt: BluetoothGatt? = null
    var result: Map<String, Any?>? = null

    fun settle(payload: Map<String, Any?>) {
      if (settled.compareAndSet(false, true)) {
        result = payload
        latch.countDown()
      }
    }

    val callback = object : BluetoothGattCallback() {
      override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
        if (newState == BluetoothProfile.STATE_CONNECTED) {
          gatt.discoverServices()
        } else {
          settle(outcome("connection-lost", "The peripheral disconnected before the operation completed.", startedAt))
        }
      }

      override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          settle(outcome("failed", "Service discovery failed with status $status.", startedAt))
          return
        }
        val service = gatt.getService(serviceId)
        if (service == null) {
          settle(outcome("unsupported", "The service was not present on the connected peripheral.", startedAt))
          return
        }
        val characteristic = service.getCharacteristic(characteristicId)
        if (characteristic == null) {
          settle(outcome("unsupported", "The characteristic was not present in the service.", startedAt))
          return
        }
        perform(gatt, characteristic, operation, value, startedAt, ::settle)
      }

      override fun onCharacteristicRead(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        status: Int
      ) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          settle(outcome("failed", "The read failed with status $status.", startedAt))
          return
        }
        val bytes = characteristic.value ?: ByteArray(0)
        settle(
          outcome(
            "ok",
            "Read ${bytes.size} byte(s) from the characteristic.",
            startedAt,
            value = Base64.encodeToString(bytes, Base64.NO_WRAP),
            acknowledged = true,
            evidence = "gatt-read:${characteristic.uuid}@${System.currentTimeMillis()}"
          )
        )
      }

      override fun onCharacteristicWrite(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        status: Int
      ) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          settle(outcome("failed", "The write failed with status $status.", startedAt))
          return
        }
        settle(
          outcome(
            "ok",
            "The peripheral acknowledged the write.",
            startedAt,
            acknowledged = true,
            evidence = "gatt-write:${characteristic.uuid}@${System.currentTimeMillis()}"
          )
        )
      }

      override fun onDescriptorWrite(
        gatt: BluetoothGatt,
        descriptor: BluetoothGattDescriptor,
        status: Int
      ) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          settle(outcome("failed", "Enabling notifications failed with status $status.", startedAt))
          return
        }
        settle(
          outcome(
            "ok",
            "The peripheral acknowledged the subscription.",
            startedAt,
            acknowledged = true,
            evidence = "gatt-subscribe:${descriptor.characteristic.uuid}@${System.currentTimeMillis()}"
          )
        )
      }
    }

    try {
      gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        device.connectGatt(context, false, callback, android.bluetooth.BluetoothDevice.TRANSPORT_LE)
      } else {
        device.connectGatt(context, false, callback)
      }
      if (gatt == null) {
        return outcome("failed", "The platform refused to open a GATT connection.", startedAt)
      }
      // Bounded: a peripheral that never answers must not hang the caller.
      latch.await(bounded, TimeUnit.MILLISECONDS)
    } catch (error: SecurityException) {
      return outcome("permission-denied", "Bluetooth permission was revoked during the operation.", startedAt)
    } catch (error: IllegalStateException) {
      return outcome("failed", "The GATT client rejected the operation: ${error.message}", startedAt)
    } finally {
      try {
        gatt?.disconnect()
        gatt?.close()
      } catch (_: SecurityException) {
        // Nothing to clean up.
      }
    }

    return result ?: outcome(
      "failed",
      "The operation did not complete within ${bounded}ms.",
      startedAt
    )
  }

  /**
   * Issue the platform call for the requested operation.
   *
   * The characteristic's own property mask is checked first. The JS planner has
   * already refused an operation the discovered properties do not permit, but
   * this is a second, independent gate: a native call must never be issued
   * against a characteristic that cannot serve it.
   */
  @SuppressLint("MissingPermission")
  private fun perform(
    gatt: BluetoothGatt,
    characteristic: BluetoothGattCharacteristic,
    operation: String,
    value: String?,
    startedAt: Long,
    settle: (Map<String, Any?>) -> Unit
  ) {
    val mask = characteristic.properties
    when (operation) {
      "read" -> {
        if (mask and BluetoothGattCharacteristic.PROPERTY_READ == 0) {
          settle(outcome("unsupported", "The characteristic does not report the read property.", startedAt))
          return
        }
        if (!gatt.readCharacteristic(characteristic)) {
          settle(outcome("failed", "The platform refused to start the read.", startedAt))
        }
      }
      "write" -> {
        val writable = mask and BluetoothGattCharacteristic.PROPERTY_WRITE != 0 ||
          mask and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0 ||
          mask and BluetoothGattCharacteristic.PROPERTY_SIGNED_WRITE != 0
        if (!writable) {
          settle(outcome("unsupported", "The characteristic does not report a write property.", startedAt))
          return
        }
        val bytes = try {
          Base64.decode(value ?: "", Base64.DEFAULT)
        } catch (error: IllegalArgumentException) {
          settle(outcome("failed", "The write value is not valid base64.", startedAt))
          return
        }
        val writeType = if (mask and BluetoothGattCharacteristic.PROPERTY_WRITE != 0) {
          BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        } else {
          BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
        }
        characteristic.writeType = writeType
        characteristic.value = bytes
        if (!gatt.writeCharacteristic(characteristic)) {
          settle(outcome("failed", "The platform refused to start the write.", startedAt))
        }
      }
      "subscribe", "unsubscribe" -> {
        val notifiable = mask and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0 ||
          mask and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0
        if (!notifiable) {
          settle(outcome("unsupported", "The characteristic does not report notify or indicate.", startedAt))
          return
        }
        val enable = operation == "subscribe"
        if (!gatt.setCharacteristicNotification(characteristic, enable)) {
          settle(outcome("failed", "The platform refused to change the notification state.", startedAt))
          return
        }
        val descriptor = characteristic.getDescriptor(cccdUuid)
        if (descriptor == null) {
          settle(outcome("unsupported", "The characteristic exposes no configuration descriptor.", startedAt))
          return
        }
        val payload = when {
          !enable -> BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
          mask and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0 ->
            BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
          else -> BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        }
        descriptor.value = payload
        if (!gatt.writeDescriptor(descriptor)) {
          settle(outcome("failed", "The platform refused to write the configuration descriptor.", startedAt))
        }
      }
      else -> settle(outcome("unsupported", "Unknown GATT operation '$operation'.", startedAt))
    }
  }

  private fun parseUuid(value: String): UUID? = try {
    UUID.fromString(value)
  } catch (_: IllegalArgumentException) {
    null
  }

  private fun outcome(
    status: String,
    detail: String,
    startedAt: Long,
    value: String? = null,
    acknowledged: Boolean = false,
    evidence: String? = null
  ): Map<String, Any?> = mapOf(
    "status" to status,
    "detail" to detail,
    "value" to value,
    "acknowledged" to acknowledged,
    "evidence" to evidence,
    "elapsedMs" to (System.currentTimeMillis() - startedAt)
  )
}
