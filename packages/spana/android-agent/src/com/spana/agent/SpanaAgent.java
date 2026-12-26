package com.spana.agent;

import android.app.UiAutomation;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Spana Lean Android Agent — zero-APK, zero-dependency on-device automation server.
 *
 * Launched directly via:
 *   CLASSPATH=/data/local/tmp/spana-android-agent.jar app_process / com.spana.agent.SpanaAgent <port>
 *
 * Speaks newline-delimited JSON (NDJSON) over a persistent localhost TCP socket
 * forwarded via `adb forward`. Uses Android's `UiAutomation` directly for:
 *   - Direct JSON accessibility hierarchy (no XML serialization overhead)
 *   - On-device single-round-trip element queries (`find`)
 *   - Direct `MotionEvent` / `KeyEvent` injection (sub-20ms taps, swipes, multi-touch)
 *   - Atomic `ACTION_SET_TEXT` focused text replacement
 *   - Fast PNG screenshots via `UiAutomation.takeScreenshot()`
 */
public final class SpanaAgent {
  private static volatile boolean running = true;
  private static UiAutomation uiAutomation;
  private static HandlerThread uiaThread;
  private static ServerSocket serverSocket;

  private static final Set<String> ACCEPT_ALERT_IDS = new HashSet<>();
  private static final Set<String> DENY_ALERT_IDS = new HashSet<>();

  static {
    ACCEPT_ALERT_IDS.add("com.android.permissioncontroller:id/permission_allow_button");
    ACCEPT_ALERT_IDS.add("com.android.permissioncontroller:id/permission_allow_foreground_only_button");
    ACCEPT_ALERT_IDS.add("com.android.permissioncontroller:id/permission_allow_one_time_button");
    ACCEPT_ALERT_IDS.add("com.android.packageinstaller:id/permission_allow_button");
    ACCEPT_ALERT_IDS.add("android:id/button1");

    DENY_ALERT_IDS.add("com.android.permissioncontroller:id/permission_deny_button");
    DENY_ALERT_IDS.add("com.android.permissioncontroller:id/permission_deny_and_dont_ask_again_button");
    DENY_ALERT_IDS.add("com.android.packageinstaller:id/permission_deny_button");
    DENY_ALERT_IDS.add("android:id/button2");
  }

  public static void main(String[] args) {
    // app_process has no main looper by default; Android 16's
    // AccessibilityInteractionClient constructs a Handler on Looper.getMainLooper()
    // while UiAutomation connects (otherwise throws NPE on Looper.mQueue).
    if (Looper.getMainLooper() == null) {
      Looper.prepareMainLooper();
    }

    int port = args.length > 0 ? Integer.parseInt(args[0]) : 6791;

    Runtime.getRuntime().addShutdownHook(new Thread(SpanaAgent::cleanup));

    try {
      connectUiAutomation();
      serverSocket = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
      System.out.println("SPANA_AGENT_READY port=" + port);
      System.out.flush();

      while (running) {
        Socket client;
        try {
          client = serverSocket.accept();
        } catch (Exception e) {
          if (!running) break;
          continue;
        }
        client.setTcpNoDelay(true);
        final Socket accepted = client;
        Thread t = new Thread(() -> handleClient(accepted), "spana-client");
        t.setDaemon(true);
        t.start();
      }
    } catch (Throwable t) {
      t.printStackTrace(System.err);
      System.exit(1);
    } finally {
      cleanup();
    }
  }

  private static void connectUiAutomation() throws Exception {
    uiaThread = new HandlerThread("spana-uia");
    uiaThread.start();
    Looper looper = uiaThread.getLooper();

    Class<?> iConnClass = Class.forName("android.app.IUiAutomationConnection");
    Class<?> connClass = Class.forName("android.app.UiAutomationConnection");
    Object conn = connClass.getDeclaredConstructor().newInstance();

    Constructor<UiAutomation> ctor =
        UiAutomation.class.getDeclaredConstructor(Looper.class, iConnClass);
    ctor.setAccessible(true);
    UiAutomation uia = ctor.newInstance(looper, conn);

    // Try connect(int flags) first (API 24+), fall back to connect()
    try {
      Method connectWithFlags = UiAutomation.class.getMethod("connect", int.class);
      connectWithFlags.invoke(uia, 0);
    } catch (NoSuchMethodException e) {
      Method connect = UiAutomation.class.getMethod("connect");
      connect.invoke(uia);
    }

    uiAutomation = uia;
  }

  private static synchronized void cleanup() {
    running = false;
    if (serverSocket != null) {
      try {
        serverSocket.close();
      } catch (Throwable ignored) {}
      serverSocket = null;
    }
    if (uiAutomation != null) {
      try {
        Method disconnect = UiAutomation.class.getMethod("disconnect");
        disconnect.invoke(uiAutomation);
      } catch (Throwable ignored) {}
      uiAutomation = null;
    }
    if (uiaThread != null) {
      try {
        uiaThread.quitSafely();
      } catch (Throwable ignored) {}
      uiaThread = null;
    }
  }

  private static void handleClient(Socket client) {
    try (
        BufferedReader reader =
            new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter writer =
            new BufferedWriter(new OutputStreamWriter(client.getOutputStream(), StandardCharsets.UTF_8))
    ) {
      String line;
      while (running && (line = reader.readLine()) != null) {
        if (line.isEmpty()) continue;
        JSONObject response = dispatchLine(line);
        writer.write(response.toString());
        writer.newLine();
        writer.flush();
      }
    } catch (Throwable ignored) {
      // Client disconnected
    } finally {
      try {
        client.close();
      } catch (Throwable ignored) {}
    }
  }

  private static JSONObject dispatchLine(String line) {
    int id = 0;
    try {
      JSONObject req = new JSONObject(line);
      id = req.optInt("id", 0);
      String method = req.getString("method");
      JSONObject params = req.optJSONObject("params");
      if (params == null) params = new JSONObject();

      Object result = handleMethod(method, params);
      JSONObject ok = new JSONObject();
      ok.put("id", id);
      ok.put("result", result == null ? JSONObject.NULL : result);
      return ok;
    } catch (Throwable t) {
      JSONObject err = new JSONObject();
      try {
        err.put("id", id);
        err.put("error", t.getMessage() != null ? t.getMessage() : t.toString());
      } catch (Throwable ignored) {}
      return err;
    }
  }

  private static final Object METHOD_LOCK = new Object();

  private static Object handleMethod(String method, JSONObject params) throws Exception {
    if ("ping".equals(method)) {
      JSONObject res = new JSONObject();
      res.put("ok", true);
      res.put("agent", "spana-android-agent");
      return res;
    }
    synchronized (METHOD_LOCK) {
      return handleMethodLocked(method, params);
    }
  }

  private static Object handleMethodLocked(String method, JSONObject params) throws Exception {
    switch (method) {
      case "shutdown": {
        running = false;
        new Thread(() -> {
          try {
            Thread.sleep(25);
          } catch (InterruptedException ignored) {}
          cleanup();
          System.exit(0);
        }).start();
        return true;
      }
      case "windowSize":
        return getWindowSize();
      case "dumpHierarchy":
        return dumpHierarchy();
      case "findElements":
        return findElements(params);
      case "batch": {
        JSONArray ops = params.optJSONArray("ops");
        if (ops == null) throw new IllegalArgumentException("batch requires ops array");
        JSONArray steps = new JSONArray();
        JSONObject out = new JSONObject();
        for (int i = 0; i < ops.length(); i++) {
          JSONObject sub = ops.getJSONObject(i);
          String op = sub.optString("op");
          long t0 = System.nanoTime();
          boolean ok = true;
          String err = "";
          try {
            if ("tap".equals(op)) {
              JSONObject query = sub.optJSONObject("query");
              if (query != null) {
                JSONArray found = findElements(query);
                if (found.length() == 0) throw new RuntimeException("element not found");
                JSONObject b = found.getJSONObject(0).getJSONObject("bounds");
                float cx = (float) (b.getDouble("x") + b.getDouble("width") / 2.0);
                float cy = (float) (b.getDouble("y") + b.getDouble("height") / 2.0);
                injectTap(cx, cy, 20, sub.optBoolean("sync", false));
              } else {
                injectTap((float) sub.getDouble("x"), (float) sub.getDouble("y"), 20, sub.optBoolean("sync", false));
              }
            } else if ("expectVisible".equals(op)) {
              JSONArray found = findElements(sub.getJSONObject("query"));
              if (found.length() == 0) throw new RuntimeException("element not visible");
            } else if ("expectHidden".equals(op)) {
              JSONArray found = findElements(sub.getJSONObject("query"));
              if (found.length() > 0) throw new RuntimeException("element still visible");
            } else if ("inputText".equals(op) || "fill".equals(op)) {
              replaceFocusedText(sub.optString("text", ""));
            } else if ("pressKey".equals(op)) {
              pressKeyCode(sub.optInt("keyCode", 0));
            } else {
              throw new IllegalArgumentException("unsupported batch op: " + op);
            }
          } catch (Throwable t) {
            ok = false;
            err = t.getMessage() != null ? t.getMessage() : t.toString();
          }
          JSONObject step = new JSONObject();
          step.put("command", op);
          step.put("status", ok ? "passed" : "failed");
          step.put("durationMs", (System.nanoTime() - t0) / 1_000_000.0);
          if (!ok) step.put("error", err);
          steps.put(step);
          if (!ok) {
            out.put("ok", false);
            out.put("failedIndex", i);
            out.put("error", err);
            out.put("steps", steps);
            return out;
          }
        }
        out.put("ok", true);
        out.put("steps", steps);
        return out;
      }
      case "tap":
        injectTap(
            (float) params.getDouble("x"),
            (float) params.getDouble("y"),
            20,
            params.optBoolean("sync", false));
        return true;
      case "doubleTap": {
        float x = (float) params.getDouble("x");
        float y = (float) params.getDouble("y");
        boolean sync = params.optBoolean("sync", false);
        injectTap(x, y, 20, sync);
        SystemClock.sleep(45);
        injectTap(x, y, 20, sync);
        return true;
      }
      case "longPress":
        injectTap(
            (float) params.getDouble("x"),
            (float) params.getDouble("y"),
            Math.max(50, params.optInt("duration", 800)),
            params.optBoolean("sync", false));
        return true;
      case "swipe":
        injectSwipe(
            (float) params.getDouble("startX"),
            (float) params.getDouble("startY"),
            (float) params.getDouble("endX"),
            (float) params.getDouble("endY"),
            Math.max(50, params.optInt("duration", 300)),
            params.optBoolean("sync", false));
        return true;
      case "multiTouch":
        injectMultiTouch(params.getJSONArray("sequences"));
        return true;
      case "replaceFocusedText":
        return setFocusedText(params.getString("text"), true);
      case "inputText":
        return setFocusedText(params.getString("text"), false);
      case "pressKeyCode":
        injectKeyCode(params.getInt("keyCode"));
        return true;
      case "screenshot":
        return takeScreenshotBase64(
            params.optString("format", "png"),
            params.optInt("quality", 80));
      case "setOrientation":
        setOrientation(params.getString("orientation"));
        return true;
      case "acceptSystemAlert":
        return handleSystemAlert(true);
      case "dismissSystemAlert":
        return handleSystemAlert(false);
      default:
        throw new IllegalArgumentException("Unknown method: " + method);
    }
  }

  // ---------------------------------------------------------------------------
  // Display / window size
  // ---------------------------------------------------------------------------

  private static JSONObject getWindowSize() throws Exception {
    int width = 0;
    int height = 0;

    // 1. Try DisplayManagerGlobal (works across all Android API levels)
    try {
      Class<?> dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal");
      Object dmg = dmgClass.getMethod("getInstance").invoke(null);
      Object info = dmgClass.getMethod("getDisplayInfo", int.class).invoke(dmg, 0);
      if (info != null) {
        width = info.getClass().getField("logicalWidth").getInt(info);
        height = info.getClass().getField("logicalHeight").getInt(info);
      }
    } catch (Throwable ignored) {}

    // 2. Fallback to root window bounds
    if (width <= 0 || height <= 0) {
      AccessibilityNodeInfo root = uiAutomation.getRootInActiveWindow();
      if (root != null) {
        Rect r = new Rect();
        root.getBoundsInScreen(r);
        width = r.width();
        height = r.height();
        root.recycle();
      }
    }

    if (width <= 0) width = 1080;
    if (height <= 0) height = 1920;

    JSONObject out = new JSONObject();
    out.put("width", width);
    out.put("height", height);
    return out;
  }

  private static void setOrientation(String orientation) {
    int rotation =
        "LANDSCAPE".equalsIgnoreCase(orientation)
            ? UiAutomation.ROTATION_FREEZE_90
            : UiAutomation.ROTATION_FREEZE_0;
    uiAutomation.setRotation(rotation);
  }

  // ---------------------------------------------------------------------------
  // Accessibility hierarchy & on-device queries
  // ---------------------------------------------------------------------------

  // React Native can update a nested label without invalidating the cached
  // accessibility subtree. Refresh once per query, not once per descendant.
  private static void refreshAccessibilityCache() {
    if (Build.VERSION.SDK_INT >= 34) {
      uiAutomation.clearCache();
    } else {
      // Before API 34 setServiceInfo clears this connection's node cache.
      android.accessibilityservice.AccessibilityServiceInfo info = uiAutomation.getServiceInfo();
      if (info != null) uiAutomation.setServiceInfo(info);
    }
  }

  private static List<AccessibilityNodeInfo> getRoots() {
    refreshAccessibilityCache();
    List<AccessibilityNodeInfo> roots = new ArrayList<>();
    try {
      List<AccessibilityWindowInfo> windows = uiAutomation.getWindows();
      if (windows != null && !windows.isEmpty()) {
        for (AccessibilityWindowInfo win : windows) {
          AccessibilityNodeInfo root = win.getRoot();
          if (root != null) {
            roots.add(root);
          }
        }
      }
    } catch (Throwable ignored) {}

    if (roots.isEmpty()) {
      AccessibilityNodeInfo active = uiAutomation.getRootInActiveWindow();
      if (active != null) {
        roots.add(active);
      }
    }
    return roots;
  }

  private static JSONObject dumpHierarchy() throws Exception {
    List<AccessibilityNodeInfo> roots = getRoots();
    try {
      if (roots.isEmpty()) {
        JSONObject empty = new JSONObject();
        empty.put("elementType", "hierarchy");
        JSONObject bounds = new JSONObject();
        bounds.put("x", 0);
        bounds.put("y", 0);
        bounds.put("width", 0);
        bounds.put("height", 0);
        empty.put("bounds", bounds);
        empty.put("children", new JSONArray());
        return empty;
      }
      if (roots.size() == 1) {
        return nodeToJson(roots.get(0), 0);
      }
      JSONObject wrapper = new JSONObject();
      wrapper.put("elementType", "hierarchy");
      JSONObject bounds = new JSONObject();
      bounds.put("x", 0);
      bounds.put("y", 0);
      bounds.put("width", 0);
      bounds.put("height", 0);
      wrapper.put("bounds", bounds);
      JSONArray children = new JSONArray();
      for (AccessibilityNodeInfo r : roots) {
        children.put(nodeToJson(r, 0));
      }
      wrapper.put("children", children);
      return wrapper;
    } finally {
      for (AccessibilityNodeInfo r : roots) {
        try {
          r.recycle();
        } catch (Throwable ignored) {}
      }
    }
  }

  private static JSONObject nodeToJson(AccessibilityNodeInfo node, int depth) throws Exception {
    JSONObject obj = new JSONObject();
    if (depth > 96) return obj;

    String viewId = node.getViewIdResourceName();
    if (viewId != null && !viewId.isEmpty()) {
      obj.put("id", viewId);
    }

    CharSequence textCs = node.getText();
    if (textCs != null && textCs.length() > 0) {
      obj.put("text", textCs.toString());
    }

    CharSequence descCs = node.getContentDescription();
    if (descCs != null && descCs.length() > 0) {
      obj.put("accessibilityLabel", descCs.toString());
    }

    CharSequence classCs = node.getClassName();
    if (classCs != null && classCs.length() > 0) {
      obj.put("elementType", classCs.toString());
    }

    Rect rect = new Rect();
    node.getBoundsInScreen(rect);
    JSONObject bounds = new JSONObject();
    bounds.put("x", rect.left);
    bounds.put("y", rect.top);
    bounds.put("width", Math.max(0, rect.width()));
    bounds.put("height", Math.max(0, rect.height()));
    obj.put("bounds", bounds);

    obj.put("enabled", node.isEnabled());
    obj.put("visible", node.isVisibleToUser());
    obj.put("focused", node.isFocused());
    obj.put("clickable", node.isClickable());
    obj.put("checked", node.isChecked());

    CharSequence pkgCs = node.getPackageName();
    if (pkgCs != null && pkgCs.length() > 0) {
      JSONObject attrs = new JSONObject();
      attrs.put("package", pkgCs.toString());
      if (viewId != null && !viewId.isEmpty()) attrs.put("resource-id", viewId);
      obj.put("attributes", attrs);
    }

    int count = node.getChildCount();
    if (count > 0) {
      JSONArray children = new JSONArray();
      for (int i = 0; i < count; i++) {
        AccessibilityNodeInfo child = node.getChild(i);
        if (child != null) {
          try {
            children.put(nodeToJson(child, depth + 1));
          } finally {
            try {
              child.recycle();
            } catch (Throwable ignored) {}
          }
        }
      }
      if (children.length() > 0) {
        obj.put("children", children);
      }
    }

    return obj;
  }

  private static JSONArray findElements(JSONObject params) throws Exception {
    String id = params.optString("id", null);
    String text = params.optString("text", null);
    boolean exact = params.optBoolean("exact", false);
    String label = params.optString("accessibilityLabel", null);
    JSONArray classNames = params.optJSONArray("classNames");
    Set<String> allowedClasses = null;
    if (classNames != null && classNames.length() > 0) {
      allowedClasses = new HashSet<>();
      for (int i = 0; i < classNames.length(); i++) {
        allowedClasses.add(classNames.getString(i).toLowerCase(Locale.ROOT));
      }
    }

    JSONArray matches = new JSONArray();
    List<AccessibilityNodeInfo> roots = getRoots();
    try {
      for (AccessibilityNodeInfo root : roots) {
        collectMatches(root, id, text, exact, label, allowedClasses, matches, 0);
      }
    } finally {
      for (AccessibilityNodeInfo r : roots) {
        try {
          r.recycle();
        } catch (Throwable ignored) {}
      }
    }
    return matches;
  }

  private static void collectMatches(
      AccessibilityNodeInfo node,
      String id,
      String text,
      boolean exact,
      String label,
      Set<String> allowedClasses,
      JSONArray out,
      int depth)
      throws Exception {
    if (node == null || depth > 96) return;

    boolean matched = true;
    if (id != null && !id.isEmpty()) {
      String vid = node.getViewIdResourceName();
      if (vid == null || !vid.equals(id)) matched = false;
    }
    if (matched && label != null && !label.isEmpty()) {
      CharSequence desc = node.getContentDescription();
      if (desc == null || !desc.toString().equals(label)) matched = false;
    }
    if (matched && text != null) {
      CharSequence t = node.getText();
      if (t == null) {
        matched = false;
      } else {
        String actual = t.toString().trim();
        String expected = text.trim();
        if (exact) {
          if (!actual.equals(expected)) matched = false;
        } else {
          if (!actual.toLowerCase(Locale.ROOT).contains(expected.toLowerCase(Locale.ROOT))) {
            matched = false;
          }
        }
      }
    }
    if (matched && allowedClasses != null) {
      CharSequence cls = node.getClassName();
      if (cls == null || !allowedClasses.contains(cls.toString().toLowerCase(Locale.ROOT))) {
        matched = false;
      }
    }

    if (matched && node.isVisibleToUser()) {
      Rect rect = new Rect();
      node.getBoundsInScreen(rect);
      if (rect.width() > 0 && rect.height() > 0) {
        out.put(leafNodeToJson(node, rect));
      }
    }

    int count = node.getChildCount();
    for (int i = 0; i < count; i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      if (child != null) {
        try {
          collectMatches(child, id, text, exact, label, allowedClasses, out, depth + 1);
        } finally {
          try {
            child.recycle();
          } catch (Throwable ignored) {}
        }
      }
    }
  }

  private static JSONObject leafNodeToJson(AccessibilityNodeInfo node, Rect rect) throws Exception {
    JSONObject obj = new JSONObject();
    String viewId = node.getViewIdResourceName();
    if (viewId != null && !viewId.isEmpty()) obj.put("id", viewId);
    CharSequence textCs = node.getText();
    if (textCs != null && textCs.length() > 0) obj.put("text", textCs.toString());
    CharSequence descCs = node.getContentDescription();
    if (descCs != null && descCs.length() > 0) obj.put("accessibilityLabel", descCs.toString());
    CharSequence classCs = node.getClassName();
    if (classCs != null && classCs.length() > 0) obj.put("elementType", classCs.toString());

    JSONObject bounds = new JSONObject();
    bounds.put("x", rect.left);
    bounds.put("y", rect.top);
    bounds.put("width", Math.max(0, rect.width()));
    bounds.put("height", Math.max(0, rect.height()));
    obj.put("bounds", bounds);

    obj.put("enabled", node.isEnabled());
    obj.put("visible", node.isVisibleToUser());
    obj.put("focused", node.isFocused());
    obj.put("clickable", node.isClickable());
    obj.put("checked", node.isChecked());
    return obj;
  }

  // ---------------------------------------------------------------------------
  // System alerts (permission prompts & Android dialogs)
  // ---------------------------------------------------------------------------

  private static boolean handleSystemAlert(boolean accept) {
    Set<String> targetIds = accept ? ACCEPT_ALERT_IDS : DENY_ALERT_IDS;
    List<AccessibilityNodeInfo> roots = getRoots();
    try {
      for (AccessibilityNodeInfo root : roots) {
        AccessibilityNodeInfo btn = findAlertButton(root, targetIds, accept, 0);
        if (btn != null) {
          try {
            Rect r = new Rect();
            btn.getBoundsInScreen(r);
            if (r.width() > 0 && r.height() > 0) {
              injectTap(r.exactCenterX(), r.exactCenterY(), 20, false);
              return true;
            }
            return btn.performAction(AccessibilityNodeInfo.ACTION_CLICK);
          } finally {
            try {
              btn.recycle();
            } catch (Throwable ignored) {}
          }
        }
      }
      return false;
    } finally {
      for (AccessibilityNodeInfo r : roots) {
        try {
          r.recycle();
        } catch (Throwable ignored) {}
      }
    }
  }

  private static AccessibilityNodeInfo findAlertButton(
      AccessibilityNodeInfo node, Set<String> targetIds, boolean accept, int depth) {
    if (node == null || depth > 48) return null;
    if (node.isVisibleToUser()) {
      String vid = node.getViewIdResourceName();
      if (vid != null && targetIds.contains(vid)) {
        return AccessibilityNodeInfo.obtain(node);
      }
      CharSequence pkg = node.getPackageName();
      CharSequence text = node.getText();
      if (node.isClickable() && pkg != null && text != null) {
        String p = pkg.toString();
        if (p.equals("com.android.permissioncontroller")
            || p.equals("com.google.android.permissioncontroller")
            || p.equals("android")) {
          String t = text.toString().trim().toLowerCase(Locale.ROOT);
          boolean match =
              accept
                  ? (t.equals("allow") || t.equals("while using the app") || t.equals("ok"))
                  : (t.equals("don't allow") || t.equals("deny") || t.equals("cancel"));
          if (match) {
            return AccessibilityNodeInfo.obtain(node);
          }
        }
      }
    }
    int count = node.getChildCount();
    for (int i = 0; i < count; i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      if (child != null) {
        try {
          AccessibilityNodeInfo found = findAlertButton(child, targetIds, accept, depth + 1);
          if (found != null) return found;
        } finally {
          try {
            child.recycle();
          } catch (Throwable ignored) {}
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Input injection (touch, swipe, multi-touch, keys, text)
  // ---------------------------------------------------------------------------

  private static void injectMotion(
      long downTime, long eventTime, int action, float x, float y, boolean sync) {
    MotionEvent event = MotionEvent.obtain(downTime, eventTime, action, x, y, 0);
    event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
    try {
      uiAutomation.injectInputEvent(event, sync);
    } finally {
      event.recycle();
    }
  }

  private static void injectTap(float x, float y, int holdMs, boolean syncEnd) {
    long downTime = SystemClock.uptimeMillis();
    injectMotion(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, false);
    if (holdMs > 0) {
      SystemClock.sleep(holdMs);
    }
    injectMotion(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, x, y, syncEnd);
  }

  private static void injectSwipe(
      float sx, float sy, float ex, float ey, int durationMs, boolean syncEnd) {
    int steps = Math.max(5, Math.min(30, durationMs / 16));
    long stepMs = Math.max(1, durationMs / steps);
    long downTime = SystemClock.uptimeMillis();

    injectMotion(downTime, downTime, MotionEvent.ACTION_DOWN, sx, sy, false);
    for (int i = 1; i <= steps; i++) {
      SystemClock.sleep(stepMs);
      float t = (float) i / (float) steps;
      float cx = sx + (ex - sx) * t;
      float cy = sy + (ey - sy) * t;
      injectMotion(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE, cx, cy, false);
    }
    injectMotion(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, ex, ey, syncEnd);
  }

  private static void injectMultiTouch(JSONArray sequences) throws Exception {
    int fingerCount = sequences.length();
    if (fingerCount == 0) return;

    // Simple synchronized pinch/zoom/multi-finger playback:
    // extract start -> end coordinates + duration per finger.
    float[] startX = new float[fingerCount];
    float[] startY = new float[fingerCount];
    float[] endX = new float[fingerCount];
    float[] endY = new float[fingerCount];
    int maxDuration = 200;

    for (int i = 0; i < fingerCount; i++) {
      JSONObject seq = sequences.getJSONObject(i);
      JSONArray actions = seq.getJSONArray("actions");
      boolean gotStart = false;
      for (int j = 0; j < actions.length(); j++) {
        JSONObject a = actions.getJSONObject(j);
        if ("move".equals(a.optString("type"))) {
          float ax = (float) a.getDouble("x");
          float ay = (float) a.getDouble("y");
          if (!gotStart) {
            startX[i] = ax;
            startY[i] = ay;
            endX[i] = ax;
            endY[i] = ay;
            gotStart = true;
          } else {
            endX[i] = ax;
            endY[i] = ay;
            maxDuration = Math.max(maxDuration, a.optInt("duration", 200));
          }
        }
      }
    }

    MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[fingerCount];
    MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[fingerCount];
    for (int i = 0; i < fingerCount; i++) {
      props[i] = new MotionEvent.PointerProperties();
      props[i].id = i;
      props[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
      coords[i] = new MotionEvent.PointerCoords();
      coords[i].x = startX[i];
      coords[i].y = startY[i];
      coords[i].pressure = 1.0f;
      coords[i].size = 1.0f;
    }

    long downTime = SystemClock.uptimeMillis();
    // Finger 0 down
    injectMultiEvent(downTime, downTime, MotionEvent.ACTION_DOWN, 1, props, coords);
    // Additional fingers down
    for (int i = 1; i < fingerCount; i++) {
      int action = MotionEvent.ACTION_POINTER_DOWN | (i << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
      injectMultiEvent(downTime, SystemClock.uptimeMillis(), action, i + 1, props, coords);
    }

    int steps = Math.max(5, Math.min(40, maxDuration / 12));
    long stepMs = Math.max(1, maxDuration / steps);
    for (int s = 1; s <= steps; s++) {
      SystemClock.sleep(stepMs);
      float t = (float) s / (float) steps;
      for (int i = 0; i < fingerCount; i++) {
        coords[i].x = startX[i] + (endX[i] - startX[i]) * t;
        coords[i].y = startY[i] + (endY[i] - startY[i]) * t;
      }
      injectMultiEvent(
          downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE, fingerCount, props, coords);
    }

    // Lift additional fingers
    for (int i = fingerCount - 1; i >= 1; i--) {
      int action = MotionEvent.ACTION_POINTER_UP | (i << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
      injectMultiEvent(downTime, SystemClock.uptimeMillis(), action, i + 1, props, coords);
    }
    // Finger 0 up
    injectMultiEvent(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, 1, props, coords);
  }

  private static void injectMultiEvent(
      long downTime,
      long eventTime,
      int action,
      int pointerCount,
      MotionEvent.PointerProperties[] props,
      MotionEvent.PointerCoords[] coords) {
    MotionEvent event =
        MotionEvent.obtain(
            downTime,
            eventTime,
            action,
            pointerCount,
            props,
            coords,
            0,
            0,
            1.0f,
            1.0f,
            0,
            0,
            InputDevice.SOURCE_TOUCHSCREEN,
            0);
    try {
      uiAutomation.injectInputEvent(event, true);
    } finally {
      event.recycle();
    }
  }

  private static void injectKeyCode(int keyCode) {
    long now = SystemClock.uptimeMillis();
    KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0);
    KeyEvent up = new KeyEvent(now, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, keyCode, 0);
    uiAutomation.injectInputEvent(down, true);
    uiAutomation.injectInputEvent(up, true);
  }

  private static boolean setFocusedText(String text, boolean replace) {
    AccessibilityNodeInfo focused = null;
    try {
      refreshAccessibilityCache();
      focused = uiAutomation.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (focused != null) {
        String nextText = text;
        if (!replace && !focused.isShowingHintText()) {
          CharSequence existing = focused.getText();
          if (existing != null && existing.length() > 0) {
            nextText = existing.toString() + text;
          }
        }
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, nextText);
        if (focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
          return true;
        }
      }
    } catch (Throwable ignored) {
    } finally {
      if (focused != null) {
        try {
          focused.recycle();
        } catch (Throwable ignored) {}
      }
    }

    // Fallback: inject key events via KeyCharacterMap for ASCII/basic chars
    KeyCharacterMap kcm = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    KeyEvent[] events = kcm.getEvents(text.toCharArray());
    if (events != null) {
      for (KeyEvent ev : events) {
        uiAutomation.injectInputEvent(ev, true);
      }
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Screenshot
  // ---------------------------------------------------------------------------

  private static String takeScreenshotBase64(String format, int quality) throws Exception {
    Bitmap bitmap = uiAutomation.takeScreenshot();
    if (bitmap == null) {
      throw new IllegalStateException("UiAutomation.takeScreenshot() returned null");
    }
    try {
      ByteArrayOutputStream baos = new ByteArrayOutputStream();
      boolean useJpeg =
          "jpeg".equalsIgnoreCase(format) || "jpg".equalsIgnoreCase(format);
      Bitmap.CompressFormat compressFormat =
          useJpeg ? Bitmap.CompressFormat.JPEG : Bitmap.CompressFormat.PNG;
      int clampedQuality = Math.max(10, Math.min(100, quality));
      bitmap.compress(compressFormat, useJpeg ? clampedQuality : 100, baos);
      return Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
    } finally {
      bitmap.recycle();
    }
  }
}
