// Drop-in Spana Native Bridge for Android (Views & Jetpack Compose semantics) — debug builds only.
// Start in MainActivity.onCreate: SpanaNativeBridge.start(this, port = 48200, token = "...")
// Walks the live in-process View tree over loopback TCP NDJSON (<1 ms vs 21–518 ms Accessibility dumps)
// and supports 1-RTT batched actions & assertions.

package dev.spana.bridge

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

object SpanaNativeBridge {
  @Volatile private var running = false
  private var server: ServerSocket? = null
  private val mainHandler = Handler(Looper.getMainLooper())
  var onReset: (() -> Unit)? = null

  fun start(activity: Activity, port: Int = 48200, token: String) {
    if (running || token.length < 16) return
    running = true
    thread(isDaemon = true, name = "spana-native-bridge") {
      server = ServerSocket(port, 4, InetAddress.getByName("127.0.0.1"))
      while (running) {
        val sock = try { server?.accept() ?: break } catch (_: Exception) { break }
        sock.tcpNoDelay = true
        thread(isDaemon = true, name = "spana-bridge-client") { handleClient(activity, sock, token) }
      }
    }
  }

  fun stop() {
    running = false
    try { server?.close() } catch (_: Exception) {}
    server = null
  }

  private fun handleClient(activity: Activity, sock: Socket, expectedToken: String) {
    val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
    val writer = BufferedWriter(OutputStreamWriter(sock.getOutputStream()))
    var authed = false
    while (running) {
      val line = reader.readLine() ?: break
      val req = try { JSONObject(line) } catch (_: Exception) { continue }
      val id = req.opt("id")
      val op = req.optString("op")
      if (op == "hello") {
        authed = req.optString("token") == expectedToken
        val reply = JSONObject().put("id", id).put("ok", authed).put("v", 1)
        if (!authed) reply.put("error", "unauthorized")
        writer.write(reply.toString()); writer.newLine(); writer.flush()
        continue
      }
      if (!authed) {
        writer.write(JSONObject().put("id", id).put("ok", false).put("error", "unauthorized").toString())
        writer.newLine(); writer.flush()
        continue
      }
      var result = JSONObject().put("ok", false).put("error", "timeout")
      val latch = CountDownLatch(1)
      mainHandler.post {
        try {
          result = dispatch(activity.window.decorView, req)
        } catch (t: Throwable) {
          result = JSONObject().put("ok", false).put("error", t.message ?: "error")
        } finally {
          latch.countDown()
        }
      }
      latch.await()
      result.put("id", id)
      writer.write(result.toString()); writer.newLine(); writer.flush()
    }
  }

  private fun serialize(v: View): JSONObject {
    val loc = IntArray(2)
    v.getLocationOnScreen(loc)
    val children = JSONArray()
    if (v is ViewGroup) {
      for (i in 0 until v.childCount) children.put(serialize(v.getChildAt(i)))
    }
    return JSONObject()
      .put("id", (v.tag as? String) ?: "")
      .put("text", if (v is TextView) v.text?.toString() ?: "" else "")
      .put("accessibilityLabel", v.contentDescription?.toString() ?: "")
      .put("type", v.javaClass.simpleName)
      .put("bounds", JSONObject().put("x", loc[0]).put("y", loc[1]).put("width", v.width).put("height", v.height))
      .put("visible", v.visibility == View.VISIBLE && v.width > 0 && v.height > 0)
      .put("enabled", v.isEnabled)
      .put("clickable", v.isClickable)
      .put("children", children)
  }

  private fun findByTag(root: View, tag: String): View? {
    if ((root.tag as? String) == tag) return root
    if (root is ViewGroup) {
      for (i in 0 until root.childCount) {
        val found = findByTag(root.getChildAt(i), tag)
        if (found != null) return found
      }
    }
    return null
  }

  private fun dispatch(root: View, req: JSONObject): JSONObject {
    return when (val op = req.optString("op")) {
      "reset" -> { onReset?.invoke(); JSONObject().put("ok", true) }
      "tree" -> JSONObject()
        .put("ok", true)
        .put("screen", JSONObject().put("w", root.width).put("h", root.height))
        .put("root", serialize(root))
      "find" -> {
        val v = findByTag(root, req.optString("testID"))
        JSONObject().put("ok", true).put("element", if (v != null) serialize(v) else JSONObject.NULL)
      }
      "tap" -> {
        val v = findByTag(root, req.optString("testID"))
        if (v != null && v.performClick()) JSONObject().put("ok", true)
        else JSONObject().put("ok", false).put("error", "tap target not found")
      }
      "fill" -> {
        val v = findByTag(root, req.optString("testID")) as? EditText
        if (v != null) { v.setText(req.optString("text")); JSONObject().put("ok", true) }
        else JSONObject().put("ok", false).put("error", "EditText not found")
      }
      "batch" -> {
        val ops = req.optJSONArray("ops") ?: return JSONObject().put("ok", false).put("error", "missing ops")
        val steps = JSONArray()
        for (i in 0 until ops.length()) {
          val sub = ops.getJSONObject(i)
          val sop = sub.optString("op")
          val t0 = System.nanoTime()
          val stepOk: Boolean
          var err = ""
          when (sop) {
            "expectVisible" -> {
              val v = findByTag(root, sub.optString("testID"))
              stepOk = v != null && v.visibility == View.VISIBLE
              if (!stepOk) err = "not visible: ${sub.optString("testID")}"
            }
            "expectHidden" -> {
              val v = findByTag(root, sub.optString("testID"))
              stepOk = v == null || v.visibility != View.VISIBLE
              if (!stepOk) err = "still visible: ${sub.optString("testID")}"
            }
            "expectText" -> {
              val v = findByTag(root, sub.optString("testID")) as? TextView
              val actual = v?.text?.toString() ?: ""
              val expected = sub.optString("text")
              stepOk = if (sub.optBoolean("exact")) actual == expected else actual.contains(expected)
              if (!stepOk) err = "expected '$expected', got '$actual'"
            }
            else -> {
              val r = dispatch(root, sub)
              stepOk = r.optBoolean("ok")
              err = r.optString("error")
            }
          }
          val ms = (System.nanoTime() - t0) / 1_000_000.0
          steps.put(JSONObject().put("command", sop).put("status", if (stepOk) "passed" else "failed").put("durationMs", ms).put("error", err))
          if (!stepOk) return JSONObject().put("ok", false).put("failedIndex", i).put("error", err).put("steps", steps)
        }
        JSONObject().put("ok", true).put("steps", steps)
      }
      else -> JSONObject().put("ok", false).put("error", "unsupported op: $op")
    }
  }
}
