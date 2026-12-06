import CoreGraphics
import Darwin
import Foundation
import XPC

// MARK: - Objective-C runtime protocols for CoreSimulator & SimulatorKit (zero private headers)

@objc private protocol SimServiceContextProtocol {
  @objc(sharedServiceContextForDeveloperDir:error:)
  static func sharedServiceContext(
    forDeveloperDir developerDir: String?,
    error: AutoreleasingUnsafeMutablePointer<NSError?>?
  ) -> AnyObject?

  @objc(defaultDeviceSetWithError:)
  func defaultDeviceSet(error: AutoreleasingUnsafeMutablePointer<NSError?>?) -> AnyObject?
}

@objc private protocol SimDeviceSetProtocol {
  @objc var devicesByUDID: NSDictionary { get }
}

@objc private protocol SimDeviceTypeProtocol {
  @objc var mainScreenSize: CGSize { get }
  @objc var mainScreenScale: Float { get }
}

@objc private protocol SimDeviceProtocol {
  @objc var state: UInt64 { get }
  @objc var deviceType: AnyObject { get }
  @objc(lookup:error:)
  func lookup(_ serviceName: String, error: AutoreleasingUnsafeMutablePointer<NSError?>?) -> mach_port_t
}

@objc private protocol SimDeviceLegacyHIDClientProtocol {
  @objc(initWithDevice:error:)
  func initWithDevice(_ device: AnyObject, error: AutoreleasingUnsafeMutablePointer<NSError?>?) -> AnyObject?

  @objc(sendWithMessage:freeWhenDone:completionQueue:completion:)
  func send(
    withMessage message: UnsafeMutableRawPointer,
    freeWhenDone: Bool,
    completionQueue: DispatchQueue,
    completion: @escaping @Sendable (NSError?) -> Void
  )
}

// MARK: - Framework loader

private func resolveDeveloperDir() -> String {
  if let env = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !env.isEmpty {
    return env
  }
  let task = Process()
  task.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  task.arguments = ["-p"]
  let pipe = Pipe()
  task.standardOutput = pipe
  task.standardError = FileHandle.nullDevice
  do {
    try task.run()
    task.waitUntilExit()
    if task.terminationStatus == 0 {
      let data = pipe.fileHandleForReading.readDataToEndOfFile()
      if let dir = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
         !dir.isEmpty {
        return dir
      }
    }
  } catch {}
  return "/Applications/Xcode.app/Contents/Developer"
}

private func loadFrameworks(developerDir: String) throws -> (simKitHandle: UnsafeMutableRawPointer?, coreSimVersion: String) {
  let coreSimPaths = [
    "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
    "\(developerDir)/Library/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
  ]
  var coreLoaded = false
  for path in coreSimPaths {
    if dlopen(path, RTLD_LAZY | RTLD_GLOBAL) != nil {
      coreLoaded = true
      break
    }
  }
  if !coreLoaded {
    throw HidError.message("Failed to dlopen CoreSimulator.framework")
  }

  let simKitPaths = [
    "\(developerDir)/Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
    "/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
  ]
  var simKitHandle: UnsafeMutableRawPointer? = nil
  for path in simKitPaths {
    if let h = dlopen(path, RTLD_LAZY | RTLD_GLOBAL) {
      simKitHandle = h
      break
    }
  }

  var version = "0"
  if let cls: AnyClass = NSClassFromString("SimDevice"),
     let v = Bundle(for: cls).infoDictionary?["CFBundleVersion"] as? String {
    version = v
  }
  return (simKitHandle, version)
}

private func shipsDTUHID(coreSimVersion: String) -> Bool {
  coreSimVersion.compare("1155.4", options: .numeric) != .orderedAscending
}

// MARK: - Errors & Transport protocol

private enum HidError: Error, CustomStringConvertible {
  case message(String)
  var description: String {
    switch self {
    case .message(let s): return s
    }
  }
}

private enum TouchPhase {
  case down
  case move
  case up
}

private protocol HidTransport {
  var name: String { get }
  func sendSingleTouch(phase: TouchPhase, ratioX: Double, ratioY: Double) throws
  func sendTwoFingerTouch(phase: TouchPhase, r1x: Double, r1y: Double, r2x: Double, r2y: Double) throws
  func sendButton(name: String, down: Bool) throws
}

// MARK: - IndigoHID transport (CoreSimulator < 1155.4, Xcode 15-26)

private final class IndigoHidTransport: HidTransport {
  let name = "indigo"

  private typealias MessageForMouseNSEventFn = @convention(c) (
    UnsafeMutablePointer<CGPoint>?,
    UnsafeMutablePointer<CGPoint>?,
    UInt32,
    UInt,
    CGSize,
    UInt32
  ) -> UnsafeMutableRawPointer?

  private typealias MessageForButtonFn = @convention(c) (Int32, Int32, Int32) -> UnsafeMutableRawPointer?

  private let client: AnyObject
  private let queue = DispatchQueue(label: "dev.spana.ios-hid.indigo")
  private let messageForMouseNSEvent: MessageForMouseNSEventFn
  private let messageForButton: MessageForButtonFn

  init(device: AnyObject, simKitHandle: UnsafeMutableRawPointer?) throws {
    guard let handle = simKitHandle else {
      throw HidError.message("SimulatorKit.framework unavailable")
    }
    guard let mouseSym = dlsym(handle, "IndigoHIDMessageForMouseNSEvent") else {
      throw HidError.message("Missing symbol IndigoHIDMessageForMouseNSEvent")
    }
    guard let buttonSym = dlsym(handle, "IndigoHIDMessageForButton") else {
      throw HidError.message("Missing symbol IndigoHIDMessageForButton")
    }
    self.messageForMouseNSEvent = unsafeBitCast(mouseSym, to: MessageForMouseNSEventFn.self)
    self.messageForButton = unsafeBitCast(buttonSym, to: MessageForButtonFn.self)

    guard let cls: AnyClass = NSClassFromString("SimulatorKit.SimDeviceLegacyHIDClient")
            ?? NSClassFromString("_TtC12SimulatorKit24SimDeviceLegacyHIDClient") else {
      throw HidError.message("SimDeviceLegacyHIDClient class not found")
    }
    let allocSel = NSSelectorFromString("alloc")
    guard let obj = (cls as AnyObject).perform(allocSel)?.takeUnretainedValue() else {
      throw HidError.message("Failed to allocate SimDeviceLegacyHIDClient")
    }
    var err: NSError? = nil
    let typed = unsafeBitCast(obj, to: SimDeviceLegacyHIDClientProtocol.self)
    guard let initialized = typed.initWithDevice(device, error: &err) else {
      throw HidError.message("SimDeviceLegacyHIDClient init failed: \(err?.localizedDescription ?? "unknown")")
    }
    self.client = initialized
  }

  private final class ErrorBox: @unchecked Sendable {
    var error: NSError? = nil
  }

  private func sendRaw(_ buffer: UnsafeMutableRawPointer) throws {
    let sema = DispatchSemaphore(value: 0)
    let box = ErrorBox()
    let typed = unsafeBitCast(client, to: SimDeviceLegacyHIDClientProtocol.self)
    typed.send(withMessage: buffer, freeWhenDone: true, completionQueue: queue) { error in
      box.error = error
      sema.signal()
    }
    let waited = sema.wait(timeout: .now() + .seconds(5))
    if waited == .timedOut {
      throw HidError.message("IndigoHID send timed out")
    }
    if let err = box.error {
      throw HidError.message("IndigoHID send failed: \(err.localizedDescription)")
    }
  }

  func sendSingleTouch(phase: TouchPhase, ratioX: Double, ratioY: Double) throws {
    var pt = CGPoint(x: ratioX, y: ratioY)
    let eventType: UInt = (phase == .up) ? 2 : 1
    guard let source = messageForMouseNSEvent(&pt, nil, 0x32, eventType, CGSize(width: 1, height: 1), 0) else {
      throw HidError.message("IndigoHIDMessageForMouseNSEvent returned nil")
    }
    defer { free(source) }

    // Patch xRatio (0x3c) and yRatio (0x44) inside source's IndigoTouch
    source.storeBytes(of: ratioX, toByteOffset: 0x3c, as: Double.self)
    source.storeBytes(of: ratioY, toByteOffset: 0x44, as: Double.self)

    // Build 2-payload single-touch IndigoMessage (0x140 = 320 bytes; payload stride = 0x90)
    let payloadStride = 0x90
    let touchSize = 0x70
    let msgSize = 0x20 + payloadStride * 2
    guard let dest = calloc(1, msgSize) else {
      throw HidError.message("calloc failed for IndigoMessage")
    }
    dest.storeBytes(of: UInt32(payloadStride), toByteOffset: 0x18, as: UInt32.self)
    dest.storeBytes(of: UInt8(2), toByteOffset: 0x1c, as: UInt8.self) // IndigoEventTypeTouch
    dest.storeBytes(of: UInt32(0x0000_000B), toByteOffset: 0x20, as: UInt32.self) // eventKind
    dest.storeBytes(of: mach_absolute_time(), toByteOffset: 0x24, as: UInt64.self)
    memcpy(dest.advanced(by: 0x30), source.advanced(by: 0x30), touchSize)

    // Duplicate payload 1 (0x20..0xB0) into payload 2 (0xB0..0x140) and tag field1=1, field2=2
    memcpy(dest.advanced(by: 0x20 + payloadStride), dest.advanced(by: 0x20), payloadStride)
    dest.storeBytes(of: UInt32(1), toByteOffset: 0x20 + payloadStride + 0x10, as: UInt32.self)
    dest.storeBytes(of: UInt32(2), toByteOffset: 0x20 + payloadStride + 0x14, as: UInt32.self)

    try sendRaw(dest)
  }

  func sendTwoFingerTouch(phase: TouchPhase, r1x: Double, r1y: Double, r2x: Double, r2y: Double) throws {
    var pt1 = CGPoint(x: r1x, y: r1y)
    var pt2 = CGPoint(x: r2x, y: r2y)
    let eventType: UInt = (phase == .up) ? 2 : 1
    guard let msg = messageForMouseNSEvent(&pt1, &pt2, 0x32, eventType, CGSize(width: 1, height: 1), 0) else {
      throw HidError.message("IndigoHIDMessageForMouseNSEvent (2-finger) returned nil")
    }
    // Payload 1 at 0x20, Payload 2 at 0xC0, Payload 3 at 0x160
    msg.storeBytes(of: r1x, toByteOffset: 0x3c, as: Double.self)
    msg.storeBytes(of: r1y, toByteOffset: 0x44, as: Double.self)
    msg.storeBytes(of: r1x, toByteOffset: 0xC0 + 0x1c, as: Double.self)
    msg.storeBytes(of: r1y, toByteOffset: 0xC0 + 0x24, as: Double.self)
    msg.storeBytes(of: r2x, toByteOffset: 0x160 + 0x1c, as: Double.self)
    msg.storeBytes(of: r2y, toByteOffset: 0x160 + 0x24, as: Double.self)

    try sendRaw(msg)
  }

  func sendButton(name: String, down: Bool) throws {
    let source: Int32
    switch name.lowercased() {
    case "home": source = 0x0 // ButtonEventSourceHomeButton
    case "lock", "side": source = 0x1 // ButtonEventSourceLock
    case "volumeup": source = 0x2
    case "volumedown": source = 0x3
    default:
      throw HidError.message("Unsupported HID button: \(name)")
    }
    let op: Int32 = down ? 1 : 2
    guard let msg = messageForButton(0x33, op, source) else {
      throw HidError.message("IndigoHIDMessageForButton returned nil")
    }
    try sendRaw(msg)
  }
}

// MARK: - DTUHID transport (CoreSimulator >= 1155.4, Xcode 27+)

private final class DtuHidTransport: HidTransport {
  let name = "dtuhid"
  private static let serviceName = "com.apple.coredevice.feature.remote.hid.digitizer"

  private typealias EndpointFromPortFn = @convention(c) (mach_port_t, UInt64, UInt64) -> Unmanaged<AnyObject>?
  private typealias ConnectionFromEndpointFn = @convention(c) (xpc_object_t) -> Unmanaged<AnyObject>?
  private typealias EnableSim2HostFn = @convention(c) (xpc_connection_t) -> Void

  private let connection: xpc_connection_t
  private let queue = DispatchQueue(label: "dev.spana.ios-hid.dtuhid")

  init(device: AnyObject) throws {
    guard let handle = dlopen(nil, RTLD_NOW) else {
      throw HidError.message("dlopen(nil) failed")
    }
    defer { dlclose(handle) }
    guard
      let epSym = dlsym(handle, "xpc_endpoint_create_mach_port_4sim"),
      let connSym = dlsym(handle, "xpc_connection_create_from_endpoint"),
      let sim2hostSym = dlsym(handle, "xpc_connection_enable_sim2host_4sim")
    else {
      throw HidError.message("DTUHID private XPC symbols unavailable")
    }
    let endpointFromPort = unsafeBitCast(epSym, to: EndpointFromPortFn.self)
    let connectionFromEndpoint = unsafeBitCast(connSym, to: ConnectionFromEndpointFn.self)
    let enableSim2Host = unsafeBitCast(sim2hostSym, to: EnableSim2HostFn.self)

    let simDevice = unsafeBitCast(device, to: SimDeviceProtocol.self)
    var err: NSError? = nil
    let port = simDevice.lookup(Self.serviceName, error: &err)
    guard port != MACH_PORT_NULL else {
      throw HidError.message("DTUHID lookup failed: \(err?.localizedDescription ?? "null port")")
    }
    guard
      let endpoint = endpointFromPort(port, 0, 0)?.takeRetainedValue() as? xpc_object_t,
      let conn = connectionFromEndpoint(endpoint)?.takeRetainedValue() as? xpc_connection_t
    else {
      throw HidError.message("DTUHID failed to create XPC connection")
    }
    enableSim2Host(conn)
    xpc_connection_set_target_queue(conn, queue)
    xpc_connection_set_event_handler(conn) { _ in }
    xpc_connection_resume(conn)
    self.connection = conn
  }

  private func buildEnvelope(messageType: String, payload: xpc_object_t) -> xpc_object_t {
    let dict = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_string(dict, "messageType", messageType)
    xpc_dictionary_set_bool(dict, "isBarrier", false)
    xpc_dictionary_set_string(dict, "featureIdentifier", Self.serviceName)
    xpc_dictionary_set_value(dict, "payload", payload)
    return dict
  }

  private func sendDict(_ dict: xpc_object_t, flush: Bool) throws {
    xpc_connection_send_message(connection, dict)
    if flush {
      let sema = DispatchSemaphore(value: 0)
      xpc_connection_send_barrier(connection) {
        sema.signal()
      }
      if sema.wait(timeout: .now() + .seconds(5)) == .timedOut {
        throw HidError.message("DTUHID barrier timed out")
      }
    }
  }

  private func dtuEventType(_ phase: TouchPhase) -> UInt64 {
    switch phase {
    case .down: return 0 // start
    case .move: return 1 // position
    case .up: return 2   // end
    }
  }

  func sendSingleTouch(phase: TouchPhase, ratioX: Double, ratioY: Double) throws {
    let p1 = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_double(p1, "x", ratioX)
    xpc_dictionary_set_double(p1, "y", ratioY)

    let payload = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_value(payload, "pointOne", p1)
    xpc_dictionary_set_uint64(payload, "eventType", dtuEventType(phase))
    xpc_dictionary_set_uint64(payload, "edge", 0)
    xpc_dictionary_set_uint64(payload, "target", 0)

    try sendDict(buildEnvelope(messageType: "IndigoDigitizerEvent", payload: payload), flush: phase == .up)
  }

  func sendTwoFingerTouch(phase: TouchPhase, r1x: Double, r1y: Double, r2x: Double, r2y: Double) throws {
    let p1 = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_double(p1, "x", r1x)
    xpc_dictionary_set_double(p1, "y", r1y)

    let p2 = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_double(p2, "x", r2x)
    xpc_dictionary_set_double(p2, "y", r2y)

    let payload = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_value(payload, "pointOne", p1)
    xpc_dictionary_set_value(payload, "pointTwo", p2)
    xpc_dictionary_set_uint64(payload, "eventType", dtuEventType(phase))
    xpc_dictionary_set_uint64(payload, "edge", 0)
    xpc_dictionary_set_uint64(payload, "target", 0)

    try sendDict(buildEnvelope(messageType: "IndigoDigitizerEvent", payload: payload), flush: phase == .up)
  }

  func sendButton(name: String, down: Bool) throws {
    let usagePage: UInt64 = 0x0C // Consumer
    let usageCode: UInt64
    switch name.lowercased() {
    case "home": usageCode = 0x40 // Menu / Home
    case "lock", "side": usageCode = 0x30 // Power
    case "volumeup": usageCode = 0xE9
    case "volumedown": usageCode = 0xEA
    default:
      throw HidError.message("Unsupported HID button: \(name)")
    }
    let payload = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_uint64(payload, "usagePage", usagePage)
    xpc_dictionary_set_uint64(payload, "usageCode", usageCode)
    xpc_dictionary_set_uint64(payload, "state", down ? 1 : 2)

    try sendDict(buildEnvelope(messageType: "IndigoButtonEvent", payload: payload), flush: !down)
  }
}

// MARK: - Device lookup & coordinate mapping

private struct ScreenMetrics {
  let pixelWidth: Double
  let pixelHeight: Double
  let scale: Double
  var pointWidth: Double { pixelWidth / scale }
  var pointHeight: Double { pixelHeight / scale }

  func toRatio(x: Double, y: Double, orientation: String?) -> (Double, Double) {
    let orient = orientation?.lowercased() ?? "portrait"
    switch orient {
    case "landscape", "landscapeleft":
      let u = x / pointHeight
      let v = y / pointWidth
      return (1.0 - v, u)
    case "landscaperight":
      let u = x / pointHeight
      let v = y / pointWidth
      return (v, 1.0 - u)
    default:
      return ((x * scale) / pixelWidth, (y * scale) / pixelHeight)
    }
  }
}

private func findDevice(udidString: String, developerDir: String) throws -> (AnyObject, ScreenMetrics) {
  guard let ctxClass: AnyClass = NSClassFromString("SimServiceContext") else {
    throw HidError.message("SimServiceContext class not found")
  }
  let ctxType = unsafeBitCast(ctxClass, to: SimServiceContextProtocol.Type.self)
  var err: NSError? = nil
  guard let ctx = ctxType.sharedServiceContext(forDeveloperDir: developerDir, error: &err) else {
    throw HidError.message("sharedServiceContext failed: \(err?.localizedDescription ?? "unknown")")
  }
  let ctxInst = unsafeBitCast(ctx, to: SimServiceContextProtocol.self)
  guard let deviceSet = ctxInst.defaultDeviceSet(error: &err) else {
    throw HidError.message("defaultDeviceSet failed: \(err?.localizedDescription ?? "unknown")")
  }
  let setInst = unsafeBitCast(deviceSet, to: SimDeviceSetProtocol.self)
  guard let uuid = UUID(uuidString: udidString) else {
    throw HidError.message("Invalid simulator UDID: \(udidString)")
  }
  guard let device = setInst.devicesByUDID[uuid as NSUUID] as AnyObject? else {
    throw HidError.message("Simulator not found: \(udidString)")
  }
  let simDev = unsafeBitCast(device, to: SimDeviceProtocol.self)
  // SimDeviceState.booted == 3
  if simDev.state != 3 {
    throw HidError.message("Simulator \(udidString) is not booted (state=\(simDev.state))")
  }
  let devType = unsafeBitCast(simDev.deviceType, to: SimDeviceTypeProtocol.self)
  let sz = devType.mainScreenSize
  let sc = Double(devType.mainScreenScale > 0 ? devType.mainScreenScale : 1)
  let metrics = ScreenMetrics(pixelWidth: Double(sz.width), pixelHeight: Double(sz.height), scale: sc)
  return (device, metrics)
}

// MARK: - JSON line helper

private func writeJSON(_ dict: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: dict),
     let str = String(data: data, encoding: .utf8) {
    print(str)
    fflush(stdout)
  }
}

private func sleepMs(_ ms: Double) {
  if ms > 0 {
    usleep(useconds_t(ms * 1000.0))
  }
}

// MARK: - Main loop

@main
struct SpanaIosHid {
  static func main() {
    let args = CommandLine.arguments
    guard args.count >= 2 else {
      writeJSON(["ready": false, "error": "Usage: spana-ios-hid <simulator-udid>"])
      exit(2)
    }
    let udid = args[1]

    do {
      let devDir = resolveDeveloperDir()
      let (simKitHandle, coreSimVersion) = try loadFrameworks(developerDir: devDir)
      let (device, metrics) = try findDevice(udidString: udid, developerDir: devDir)

      let transport: HidTransport
      if shipsDTUHID(coreSimVersion: coreSimVersion) {
        transport = try DtuHidTransport(device: device)
      } else {
        transport = try IndigoHidTransport(device: device, simKitHandle: simKitHandle)
      }

      writeJSON([
        "ready": true,
        "transport": transport.name,
        "coreSimulatorVersion": coreSimVersion,
        "screenWidth": Int(round(metrics.pointWidth)),
        "screenHeight": Int(round(metrics.pointHeight)),
        "scale": metrics.scale,
      ])

      while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let method = req["method"] as? String else {
          writeJSON(["ok": false, "error": "Invalid JSON request"])
          continue
        }
        let id = req["id"] ?? 0
        let orientation = req["orientation"] as? String

        do {
          switch method {
          case "ping":
            writeJSON(["id": id, "ok": true, "transport": transport.name])

          case "tap":
            let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
            let holdMs = (req["holdMs"] as? NSNumber)?.doubleValue ?? 35
            let (rx, ry) = metrics.toRatio(x: x, y: y, orientation: orientation)
            try transport.sendSingleTouch(phase: .down, ratioX: rx, ratioY: ry)
            sleepMs(holdMs)
            try transport.sendSingleTouch(phase: .up, ratioX: rx, ratioY: ry)
            writeJSON(["id": id, "ok": true])

          case "doubleTap":
            let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
            let (rx, ry) = metrics.toRatio(x: x, y: y, orientation: orientation)
            try transport.sendSingleTouch(phase: .down, ratioX: rx, ratioY: ry)
            sleepMs(25)
            try transport.sendSingleTouch(phase: .up, ratioX: rx, ratioY: ry)
            sleepMs(50)
            try transport.sendSingleTouch(phase: .down, ratioX: rx, ratioY: ry)
            sleepMs(25)
            try transport.sendSingleTouch(phase: .up, ratioX: rx, ratioY: ry)
            writeJSON(["id": id, "ok": true])

          case "longPress":
            let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
            let durationMs = (req["durationMs"] as? NSNumber)?.doubleValue ?? 800
            let (rx, ry) = metrics.toRatio(x: x, y: y, orientation: orientation)
            try transport.sendSingleTouch(phase: .down, ratioX: rx, ratioY: ry)
            sleepMs(durationMs)
            try transport.sendSingleTouch(phase: .up, ratioX: rx, ratioY: ry)
            writeJSON(["id": id, "ok": true])

          case "swipe":
            let fromX = (req["fromX"] as? NSNumber)?.doubleValue ?? 0
            let fromY = (req["fromY"] as? NSNumber)?.doubleValue ?? 0
            let toX = (req["toX"] as? NSNumber)?.doubleValue ?? 0
            let toY = (req["toY"] as? NSNumber)?.doubleValue ?? 0
            let durationMs = max(20, (req["durationMs"] as? NSNumber)?.doubleValue ?? 250)
            let steps = max(4, min(60, Int(round(durationMs / 16.0))))
            let stepDelay = durationMs / Double(steps)
            for i in 0...steps {
              let t = Double(i) / Double(steps)
              let cx = fromX + (toX - fromX) * t
              let cy = fromY + (toY - fromY) * t
              let (rx, ry) = metrics.toRatio(x: cx, y: cy, orientation: orientation)
              let phase: TouchPhase = (i == 0) ? .down : .move
              try transport.sendSingleTouch(phase: phase, ratioX: rx, ratioY: ry)
              if i < steps { sleepMs(stepDelay) }
            }
            let (ex, ey) = metrics.toRatio(x: toX, y: toY, orientation: orientation)
            try transport.sendSingleTouch(phase: .up, ratioX: ex, ratioY: ey)
            writeJSON(["id": id, "ok": true])

          case "pinch":
            let cx = (req["cx"] as? NSNumber)?.doubleValue ?? 0
            let cy = (req["cy"] as? NSNumber)?.doubleValue ?? 0
            let r1 = (req["r1"] as? NSNumber)?.doubleValue ?? 120
            let r2 = (req["r2"] as? NSNumber)?.doubleValue ?? 20
            let durationMs = max(20, (req["durationMs"] as? NSNumber)?.doubleValue ?? 300)
            let steps = max(4, min(60, Int(round(durationMs / 16.0))))
            let stepDelay = durationMs / Double(steps)
            for i in 0...steps {
              let t = Double(i) / Double(steps)
              let dist = r1 + (r2 - r1) * t
              let (r1x, r1y) = metrics.toRatio(x: cx - dist, y: cy, orientation: orientation)
              let (r2x, r2y) = metrics.toRatio(x: cx + dist, y: cy, orientation: orientation)
              let phase: TouchPhase = (i == 0) ? .down : .move
              try transport.sendTwoFingerTouch(phase: phase, r1x: r1x, r1y: r1y, r2x: r2x, r2y: r2y)
              if i < steps { sleepMs(stepDelay) }
            }
            let (e1x, e1y) = metrics.toRatio(x: cx - r2, y: cy, orientation: orientation)
            let (e2x, e2y) = metrics.toRatio(x: cx + r2, y: cy, orientation: orientation)
            try transport.sendTwoFingerTouch(phase: .up, r1x: e1x, r1y: e1y, r2x: e2x, r2y: e2y)
            writeJSON(["id": id, "ok": true])

          case "button":
            let btn = (req["name"] as? String) ?? "home"
            try transport.sendButton(name: btn, down: true)
            sleepMs(40)
            try transport.sendButton(name: btn, down: false)
            writeJSON(["id": id, "ok": true])

          case "quit":
            writeJSON(["id": id, "ok": true])
            exit(0)

          default:
            writeJSON(["id": id, "ok": false, "error": "Unknown method: \(method)"])
          }
        } catch {
          writeJSON(["id": id, "ok": false, "error": "\(error)"])
        }
      }
    } catch {
      writeJSON(["ready": false, "error": "\(error)"])
      exit(1)
    }
  }
}
