// Spana macOS Native Persistent Daemon
// Single-process NDJSON stdio daemon using ApplicationServices (AXUIElement) + CoreGraphics (CGEvent)
// Eliminates 150-400ms osascript/JXA cold spawn per action.
// Compile: swiftc -O -o spana-mac-daemon SpanaMacDaemon.swift

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func jsonEscape(_ value: String) -> String {
  guard let data = try? JSONSerialization.data(withJSONObject: [value]),
    let arr = String(data: data, encoding: .utf8),
    arr.count >= 2
  else {
    return "\"\""
  }
  let start = arr.index(after: arr.startIndex)
  let end = arr.index(before: arr.endIndex)
  return String(arr[start..<end])
}

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj),
    let line = String(data: data, encoding: .utf8)
  {
    print(line)
    fflush(stdout)
  }
}

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
  return err == .success ? value : nil
}

func axPoint(_ el: AXUIElement, _ name: String) -> CGPoint? {
  guard let val = axAttr(el, name), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  return AXValueGetValue(val as! AXValue, .cgPoint, &pt) ? pt : nil
}

func axSize(_ el: AXUIElement, _ name: String) -> CGSize? {
  guard let val = axAttr(el, name), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  return AXValueGetValue(val as! AXValue, .cgSize, &sz) ? sz : nil
}

func dumpNode(_ el: AXUIElement, depth: Int, maxDepth: Int) -> [String: Any] {
  var node: [String: Any] = [:]
  if let role = axAttr(el, kAXRoleAttribute) as? String {
    node["role"] = role
  }
  if let title = axAttr(el, kAXTitleAttribute) as? String, !title.isEmpty {
    node["title"] = title
  }
  if let desc = axAttr(el, kAXDescriptionAttribute) as? String, !desc.isEmpty {
    node["description"] = desc
  }
  if let id = axAttr(el, kAXIdentifierAttribute) as? String, !id.isEmpty {
    node["id"] = id
  }
  if let val = axAttr(el, kAXValueAttribute) {
    let str = String(describing: val)
    if !str.isEmpty { node["value"] = str }
  }
  if let enabled = axAttr(el, kAXEnabledAttribute) as? Bool {
    node["enabled"] = enabled
  }
  if let pt = axPoint(el, kAXPositionAttribute), let sz = axSize(el, kAXSizeAttribute) {
    node["bounds"] = [
      "x": Int(pt.x),
      "y": Int(pt.y),
      "width": Int(sz.width),
      "height": Int(sz.height),
    ]
    node["visible"] = sz.width > 0 && sz.height > 0
  }
  if depth < maxDepth, let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement], !kids.isEmpty {
    node["children"] = kids.map { dumpNode($0, depth: depth + 1, maxDepth: maxDepth) }
  }
  return node
}

func resolveApp(bundleId: String?, appName: String?) -> NSRunningApplication? {
  if let bid = bundleId, !bid.isEmpty {
    if let match = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first {
      return match
    }
  }
  if let name = appName, !name.isEmpty {
    return NSWorkspace.shared.runningApplications.first {
      ($0.localizedName ?? "").caseInsensitiveCompare(name) == .orderedSame
    }
  }
  return NSWorkspace.shared.frontmostApplication
}

func postClick(x: Double, y: Double, clicks: Int) {
  let pt = CGPoint(x: x, y: y)
  let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
  move?.post(tap: .cghidEventTap)
  for c in 1...max(1, clicks) {
    let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
    let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    down?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
    up?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
  }
}

func postDrag(sx: Double, sy: Double, ex: Double, ey: Double, durationMs: Double) {
  let steps = max(4, min(24, Int(durationMs / 16.0)))
  let start = CGPoint(x: sx, y: sy)
  CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left)?.post(tap: .cghidEventTap)
  for i in 1...steps {
    let t = Double(i) / Double(steps)
    let pt = CGPoint(x: sx + (ex - sx) * t, y: sy + (ey - sy) * t)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
  }
  let end = CGPoint(x: ex, y: ey)
  CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func postText(_ text: String) {
  let utf16 = Array(text.utf16)
  if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
    let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
  {
    down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
  }
}

func postKey(_ code: CGKeyCode) {
  CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)?.post(tap: .cghidEventTap)
  CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)
}

func handleCommand(_ req: [String: Any]) -> [String: Any] {
  let op = req["op"] as? String ?? ""
  switch op {
  case "ping":
    return ["ok": true, "pong": true, "trusted": AXIsProcessTrusted()]
  case "tree":
    let maxDepth = req["maxDepth"] as? Int ?? 12
    guard let app = resolveApp(bundleId: req["bundleId"] as? String, appName: req["appName"] as? String) else {
      return ["ok": false, "error": "Target macOS application not running"]
    }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    let windows = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] ?? []
    let tree: [String: Any] = [
      "role": "AXApplication",
      "title": app.localizedName ?? "",
      "id": app.bundleIdentifier ?? "",
      "children": windows.map { dumpNode($0, depth: 1, maxDepth: maxDepth) },
    ]
    return ["ok": true, "tree": tree]
  case "tap":
    postClick(x: req["x"] as? Double ?? 0, y: req["y"] as? Double ?? 0, clicks: req["clicks"] as? Int ?? 1)
    return ["ok": true]
  case "longPress":
    let pt = CGPoint(x: req["x"] as? Double ?? 0, y: req["y"] as? Double ?? 0)
    let ms = max(100, req["durationMs"] as? Int ?? 500)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: Double(ms) / 1000.0)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    return ["ok": true]
  case "swipe":
    postDrag(
      sx: req["startX"] as? Double ?? 0,
      sy: req["startY"] as? Double ?? 0,
      ex: req["endX"] as? Double ?? 0,
      ey: req["endY"] as? Double ?? 0,
      durationMs: req["durationMs"] as? Double ?? 250
    )
    return ["ok": true]
  case "type":
    postText(req["text"] as? String ?? "")
    return ["ok": true]
  case "key":
    postKey(CGKeyCode(req["keyCode"] as? Int ?? 36))
    return ["ok": true]
  case "screenshot":
    guard let image = CGWindowListCreateImage(.infinite, .optionOnScreenOnly, kCGNullWindowID, .bestResolution) else {
      return ["ok": false, "error": "CGWindowListCreateImage returned nil (check Screen Recording permission)"]
    }
    let rep = NSBitmapImageRep(cgImage: image)
    guard let png = rep.representation(using: .png, properties: [:]) else {
      return ["ok": false, "error": "Failed to encode screenshot PNG"]
    }
    return ["ok": true, "pngBase64": png.base64EncodedString()]
  case "batch":
    guard let ops = req["ops"] as? [[String: Any]] else {
      return ["ok": false, "error": "batch requires ops array"]
    }
    var steps: [[String: Any]] = []
    for (idx, sub) in ops.enumerated() {
      let t0 = CFAbsoluteTimeGetCurrent()
      let res = handleCommand(sub)
      let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
      let ok = (res["ok"] as? Bool) ?? false
      steps.append([
        "command": sub["op"] as? String ?? "op",
        "status": ok ? "passed" : "failed",
        "durationMs": ms,
        "error": res["error"] as? String ?? "",
      ])
      if !ok {
        return ["ok": false, "failedIndex": idx, "error": res["error"] ?? "batch op failed", "steps": steps]
      }
    }
    return ["ok": true, "steps": steps]
  default:
    return ["ok": false, "error": "Unknown op: \(op)"]
  }
}

while let line = readLine(strippingNewline: true) {
  guard !line.isEmpty,
    let data = line.data(using: .utf8),
    let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else {
    emit(["ok": false, "error": "Invalid JSON line"])
    continue
  }
  let id = parsed["id"] ?? NSNull()
  var reply = handleCommand(parsed)
  reply["id"] = id
  emit(reply)
}
