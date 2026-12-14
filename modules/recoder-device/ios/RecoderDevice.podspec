require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'RecoderDevice'
  s.version        = package['version']
  s.summary        = 'Device capability adapters for recode (Bluetooth GATT, USB/ADB, infrared).'
  s.description    = 'Native device-capability boundaries for the recode app. M0.7.2 adds GATT read, write and subscribe execution.'
  s.author         = 'remRADAR'
  s.homepage       = 'https://github.com/remRADAR/recode'
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => 'https://github.com/remRADAR/recode.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # CoreBluetooth is a system framework; it is linked, not vendored.
  s.frameworks = 'CoreBluetooth'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
