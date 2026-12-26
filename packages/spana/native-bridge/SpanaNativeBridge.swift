#if DEBUG
// Drop-in Spana Native Bridge for iOS (SwiftUI / UIKit) — DEBUG builds only.
// Start once in AppDelegate/App.init: SpanaNativeBridge.shared.start(port: 48200, token: "...")
// Walks the live UIKit/SwiftUI view hierarchy in-process (<0.5 ms vs 200-566 ms WDA XML dumps)
// and executes direct taps, input, and batched assertion sequences over loopback TCP NDJSON.

import Foundation
import Network
import UIKit

public final class SpanaNativeBridge {
  public static let shared = SpanaNativeBridge()
  private var listener: NWListener?
  private var expectedToken: String = ""
  public var onReset: (() -> Void)?

  public func start(port: UInt16 = 48200, token: String) {
    guard token.count >= 16 else { return }
    self.expectedToken = token
    guard let nwPort = NWEndpoint.Port(rawValue: port) else { return }
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: nwPort)
    guard let l = try? NWListener(using: params) else { return }
    l.newConnectionHandler = { [weak self] conn in
      self?.handle(conn)
    }
    l.start(queue: .global(qos: .userInteractive))
    self.listener = l
  }

  private func handle(_ conn: NWConnection) {
    conn.start(queue: .global(qos: .userInteractive))
    var buffer = Data()
    var authenticated = false

    func readNext() {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, _ in
        if let chunk = data { buffer.append(chunk) }
        while let nl = buffer.firstIndex(of: 0x0A) {
          let lineData = buffer.subdata(in: buffer.startIndex..<nl)
          buffer.removeSubrange(buffer.startIndex...nl)
          guard let req = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else { continue }
          let id = req["id"] ?? NSNull()
          let op = req["op"] as? String ?? ""
          if op == "hello" {
            let tok = req["token"] as? String ?? ""
            authenticated = (tok == self?.expectedToken)
            self?.send(conn, ["id": id, "ok": authenticated, "v": 1, "error": authenticated ? "" : "unauthorized"])
            continue
          }
          guard authenticated else {
            self?.send(conn, ["id": id, "ok": false, "error": "unauthorized"])
            continue
          }
          var reply: [String: Any] = [:]
          DispatchQueue.main.sync {
            reply = self?.dispatch(req) ?? ["ok": false, "error": "bridge deallocated"]
          }
          reply["id"] = id
          self?.send(conn, reply)
        }
        if !isComplete { readNext() }
      }
    }
    readNext()
  }

  private func send(_ conn: NWConnection, _ obj: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    data.append(0x0A)
    conn.send(content: data, completion: .idempotent)
  }

  private func keyWindow() -> UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow }
  }

  private func serialize(_ view: UIView) -> [String: Any] {
    let rect = view.convert(view.bounds, to: nil)
    let id = view.accessibilityIdentifier ?? ""
    var text = ""
    if let label = view as? UILabel { text = label.text ?? "" }
    else if let btn = view as? UIButton { text = btn.title(for: .normal) ?? "" }
    else if let tf = view as? UITextField { text = tf.text ?? "" }
    return [
      "id": id,
      "text": text,
      "accessibilityLabel": view.accessibilityLabel ?? "",
      "type": String(describing: type(of: view)),
      "bounds": ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height],
      "visible": !view.isHidden && view.alpha > 0.01 && rect.width > 0 && rect.height > 0,
      "enabled": (view as? UIControl)?.isEnabled ?? true,
      "clickable": view is UIControl || view.isUserInteractionEnabled,
      "children": view.subviews.map { serialize($0) },
    ]
  }

  private func findView(in root: UIView, testID: String) -> UIView? {
    if root.accessibilityIdentifier == testID { return root }
    for sub in root.subviews {
      if let found = findView(in: sub, testID: testID) { return found }
    }
    return nil
  }

  private func dispatch(_ req: [String: Any]) -> [String: Any] {
    let op = req["op"] as? String ?? ""
    guard let win = keyWindow() else { return ["ok": false, "error": "no keyWindow"] }
    switch op {
    case "reset":
      onReset?()
      return ["ok": true]
    case "tree":
      return [
        "ok": true,
        "screen": ["w": win.bounds.width, "h": win.bounds.height],
        "root": serialize(win),
      ]
    case "find":
      if let tid = req["testID"] as? String, let v = findView(in: win, testID: tid) {
        return ["ok": true, "element": serialize(v)]
      }
      return ["ok": true, "element": NSNull()]
    case "tap":
      if let tid = req["testID"] as? String, let ctrl = findView(in: win, testID: tid) as? UIControl {
        ctrl.sendActions(for: .touchUpInside)
        return ["ok": true]
      }
      let pt = CGPoint(x: req["x"] as? Double ?? 0, y: req["y"] as? Double ?? 0)
      if let hit = win.hitTest(pt, with: nil) as? UIControl {
        hit.sendActions(for: .touchUpInside)
        return ["ok": true]
      }
      return ["ok": false, "error": "tap target not found"]
    case "fill":
      if let tid = req["testID"] as? String, let tf = findView(in: win, testID: tid) as? UITextField {
        tf.text = req["text"] as? String ?? ""
        tf.sendActions(for: .editingChanged)
        return ["ok": true]
      }
      return ["ok": false, "error": "text field not found"]
    case "shot":
      let renderer = UIGraphicsImageRenderer(bounds: win.bounds)
      let data = renderer.pngData { ctx in win.layer.render(in: ctx.cgContext) }
      return ["ok": true, "pngBase64": data.base64EncodedString()]
    case "batch":
      guard let ops = req["ops"] as? [[String: Any]] else { return ["ok": false, "error": "missing ops"] }
      var steps: [[String: Any]] = []
      for (i, sub) in ops.enumerated() {
        let t0 = CFAbsoluteTimeGetCurrent()
        let sop = sub["op"] as? String ?? ""
        var ok = true
        var err = ""
        if sop == "expectVisible" {
          let tid = sub["testID"] as? String ?? ""
          ok = findView(in: win, testID: tid).map { !$0.isHidden && $0.alpha > 0.01 } ?? false
          if !ok { err = "not visible: \(tid)" }
        } else if sop == "expectHidden" {
          let tid = sub["testID"] as? String ?? ""
          ok = findView(in: win, testID: tid).map { $0.isHidden || $0.alpha <= 0.01 } ?? true
          if !ok { err = "still visible: \(tid)" }
        } else if sop == "expectText" {
          let tid = sub["testID"] as? String ?? ""
          let expected = sub["text"] as? String ?? ""
          let exact = sub["exact"] as? Bool ?? false
          let v = findView(in: win, testID: tid)
          let actual = (v as? UILabel)?.text ?? (v as? UIButton)?.title(for: .normal) ?? (v as? UITextField)?.text ?? ""
          ok = exact ? actual == expected : actual.contains(expected)
          if !ok { err = "expected '\(expected)', got '\(actual)'" }
        } else {
          let r = dispatch(sub)
          ok = r["ok"] as? Bool ?? false
          err = r["error"] as? String ?? ""
        }
        steps.append(["command": sop, "status": ok ? "passed" : "failed", "durationMs": (CFAbsoluteTimeGetCurrent() - t0) * 1000.0, "error": err])
        if !ok { return ["ok": false, "failedIndex": i, "error": err, "steps": steps] }
      }
      return ["ok": true, "steps": steps]
    default:
      return ["ok": false, "error": "unsupported op: \(op)"]
    }
  }
}
#endif
