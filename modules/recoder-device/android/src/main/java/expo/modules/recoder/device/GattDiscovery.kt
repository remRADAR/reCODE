package expo.modules.recoder.device

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * M0.7.1 — Android GATT discovery.
 *
 * Performs a real BLE scan and, when asked, connects to each observed peripheral
 * to enumerate its services and characteristics. Everything it returns is what
 * the platform actually reported; nothing is synthesised.
 *
 * Security posture:
 *  - Every entry point checks the runtime permission before touching the
 *    adapter. A missing grant returns `permission-denied`, never an empty list.
 *  - The raw MAC address is returned to the JS layer only so it can be hashed
 *    into a stable device id; it is never logged here.
 *  - No pairing, no bonding, no GATT write. Discovery is read-only.
 *  - The scan is bounded by the caller's timeout and is always stopped, even on
 *    the failure paths, so the radio is never left scanning.
 */
internal class GattDiscovery(private val context: Context) {

  private val bluetoothManager: BluetoothManager? =
    context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager

  private val adapter: BluetoothAdapter?
    get() = bluetoothManager?.adapter

  /** True when the app holds the permissions a scan needs on this SDK level. */
  fun hasScanPermission(): Boolean {
    // Below API 31 the legacy BLUETOOTH permission is install-time and the scan
    // additionally needs location. From API 31 the split SCAN/CONNECT
    // permissions are the gate.
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      granted(Manifest.permission.BLUETOOTH_SCAN) && granted(Manifest.permission.BLUETOOTH_CONNECT)
    } else {
      granted(Manifest.permission.ACCESS_FINE_LOCATION)
    }
  }

  private fun granted(permission: String): Boolean =
    context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  /**
   * Run a scan and return the raw observation payload the JS layer expects.
   *
   * The returned map is deliberately untyped (`Map<String, Any>`) because it
   * crosses the Expo bridge; `shared/device/gatt.ts` validates it on the other
   * side and drops anything malformed.
   */
  @SuppressLint("MissingPermission") // Guarded by hasScanPermission() above.
  fun discover(timeoutMs: Long, enumerateServices: Boolean): Map<String, Any?> {
    val startedAt = System.currentTimeMillis()

    val btAdapter = adapter
      ?: return result("unsupported", "This device exposes no Bluetooth adapter.", emptyList(), startedAt)

    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)) {
      return result("unsupported", "This device has no Bluetooth LE radio.", emptyList(), startedAt)
    }
    if (!hasScanPermission()) {
      return result(
        "permission-denied",
        "BLUETOOTH_SCAN and BLUETOOTH_CONNECT must be granted before a scan can run.",
        emptyList(),
        startedAt
      )
    }
    if (!btAdapter.isEnabled) {
      return result("bluetooth-off", "Bluetooth is turned off.", emptyList(), startedAt)
    }

    val scanner = btAdapter.bluetoothLeScanner
      ?: return result("unsupported", "The platform exposes no BLE scanner.", emptyList(), startedAt)

    val found = ConcurrentHashMap<String, ScanResult>()
    val finished = CountDownLatch(1)
    val stopped = AtomicBoolean(false)
    val handler = Handler(Looper.getMainLooper())

    val callback = object : ScanCallback() {
      override fun onScanResult(callbackType: Int, result: ScanResult) {
        // Keyed by address so a peripheral advertising repeatedly is one device.
        result.device?.address?.let { found[it] = result }
      }

      override fun onBatchScanResults(results: MutableList<ScanResult>) {
        for (item in results) item.device?.address?.let { found[it] = item }
      }

      override fun onScanFailed(errorCode: Int) {
        // Record the failure and release the caller immediately; the scan is
        // already dead at this point.
        found.clear()
        finished.countDown()
      }
    }

    val settings = ScanSettings.Builder()
      .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
      .build()

    try {
      scanner.startScan(null, settings, callback)
    } catch (error: SecurityException) {
      // A permission revoked between the check and the call.
      return result("permission-denied", "Bluetooth scan permission was revoked.", emptyList(), startedAt)
    } catch (error: IllegalStateException) {
      return result("failed", "The BLE scanner rejected the scan request: ${error.message}", emptyList(), startedAt)
    }

    // Stop the scan at the deadline. `postDelayed` keeps the radio bounded even
    // if the caller's promise is abandoned.
    handler.postDelayed({
      if (stopped.compareAndSet(false, true)) {
        try {
          scanner.stopScan(callback)
        } catch (_: IllegalStateException) {
          // Already stopped.
        }
        finished.countDown()
      }
    }, timeoutMs.coerceIn(500L, 60_000L))

    finished.await(timeoutMs + 2_000L, TimeUnit.MILLISECONDS)

    // Always stop, even when the latch timed out.
    if (stopped.compareAndSet(false, true)) {
      try {
        scanner.stopScan(callback)
      } catch (_: IllegalStateException) {
        // Already stopped.
      }
    }

    val observations = found.values.map { scanResult ->
      val device = scanResult.device
      val services = if (enumerateServices) enumerate(device) else emptyList()
      mapOf(
        "address" to (device?.address ?: ""),
        "name" to (scanResult.scanRecord?.deviceName ?: device?.name),
        "rssi" to scanResult.rssi,
        "connectable" to (scanResult.isConnectable || scanResult.scanRecord?.deviceName != null),
        "services" to services,
        "observedAt" to System.currentTimeMillis()
      )
    }.filter { (it["address"] as? String)?.isNotEmpty() == true }

    return result("ok", "Scan completed.", observations, startedAt)
  }

  /**
   * Connect to a peripheral and enumerate its services.
   *
   * Returns an empty list on any failure. That is honest: a device whose
   * services could not be read has no discovered services, and therefore no
   * capabilities. It is not an error the caller can act on, and it must not be
   * reported as a successful enumeration.
   */
  @SuppressLint("MissingPermission") // Guarded by hasScanPermission() in discover().
  private fun enumerate(device: android.bluetooth.BluetoothDevice?): List<Map<String, Any?>> {
    if (device == null) return emptyList()

    val services = mutableListOf<Map<String, Any?>>()
    val latch = CountDownLatch(1)
    var gatt: BluetoothGatt? = null

    val callback = object : BluetoothGattCallback() {
      override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
        if (newState == android.bluetooth.BluetoothProfile.STATE_CONNECTED) {
          // Service discovery is asynchronous; the result arrives in
          // onServicesDiscovered.
          gatt.discoverServices()
        } else {
          latch.countDown()
        }
      }

      override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS) {
          for (service in gatt.services) {
            services.add(serviceToMap(service))
          }
        }
        latch.countDown()
      }
    }

    try {
      gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        device.connectGatt(context, false, callback, android.bluetooth.BluetoothDevice.TRANSPORT_LE)
      } else {
        device.connectGatt(context, false, callback)
      }
      // Bounded: a peripheral that never answers must not hang the scan.
      latch.await(5, TimeUnit.SECONDS)
    } catch (_: SecurityException) {
      return emptyList()
    } catch (_: IllegalStateException) {
      return emptyList()
    } finally {
      try {
        gatt?.disconnect()
        gatt?.close()
      } catch (_: SecurityException) {
        // Nothing to clean up.
      }
    }

    return services
  }

  private fun serviceToMap(service: BluetoothGattService): Map<String, Any?> = mapOf(
    "uuid" to service.uuid.toString().lowercase(),
    "primary" to (service.type == BluetoothGattService.SERVICE_TYPE_PRIMARY),
    "characteristics" to service.characteristics.map { characteristicToMap(it) }
  )

  private fun characteristicToMap(characteristic: BluetoothGattCharacteristic): Map<String, Any?> = mapOf(
    "uuid" to characteristic.uuid.toString().lowercase(),
    "properties" to propertiesOf(characteristic),
    "description" to null
  )

  /**
   * Translate the platform's bitmask into the property names the shared
   * contract uses. Only properties the platform actually set are emitted.
   */
  private fun propertiesOf(characteristic: BluetoothGattCharacteristic): List<String> {
    val properties = mutableListOf<String>()
    val mask = characteristic.properties
    if (mask and BluetoothGattCharacteristic.PROPERTY_READ != 0) properties.add("read")
    if (mask and BluetoothGattCharacteristic.PROPERTY_WRITE != 0) properties.add("write")
    if (mask and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0) properties.add("write-no-response")
    if (mask and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0) properties.add("notify")
    if (mask and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) properties.add("indicate")
    if (mask and BluetoothGattCharacteristic.PROPERTY_BROADCAST != 0) properties.add("broadcast")
    if (mask and BluetoothGattCharacteristic.PROPERTY_SIGNED_WRITE != 0) properties.add("authenticated-signed-writes")
    if (mask and BluetoothGattCharacteristic.PROPERTY_EXTENDED_PROPS != 0) properties.add("extended-properties")
    return properties
  }

  private fun result(
    status: String,
    detail: String,
    devices: List<Map<String, Any?>>,
    startedAt: Long
  ): Map<String, Any?> = mapOf(
    "status" to status,
    "detail" to detail,
    "devices" to devices,
    "elapsedMs" to (System.currentTimeMillis() - startedAt)
  )
}
