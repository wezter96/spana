/**
 * Unified cross-platform native key mapping for iOS (WDA) and Android (UiAutomator2).
 *
 * Ensures common key names (`Enter`, `Tab`, `Backspace`, `Space`, `home`) work
 * consistently on both platforms and throws on unsupported keys instead of
 * silently ignoring them or sending keycode 0.
 */

export type IOSKeyAction = { kind: "button"; button: string } | { kind: "text"; text: string };

const IOS_BUTTON_MAP: Record<string, string> = {
  home: "home",
  volumeup: "volumeUp",
  volumedown: "volumeDown",
};

const IOS_TEXT_KEY_MAP: Record<string, string> = {
  enter: "\n",
  return: "\n",
  tab: "\t",
  backspace: "\b",
  space: " ",
};

const ANDROID_KEYCODE_MAP: Record<string, number> = {
  enter: 66,
  return: 66,
  tab: 61,
  backspace: 67,
  delete: 112,
  space: 62,
  escape: 111,
  esc: 111,
  home: 3,
  back: 4,
  power: 26,
  volumeup: 24,
  volumedown: 25,
  arrowup: 19,
  up: 19,
  arrowdown: 20,
  down: 20,
  arrowleft: 21,
  left: 21,
  arrowright: 22,
  right: 22,
};

/** Resolve a key name to an iOS WDA button or text keystroke, or throw if unsupported. */
export function resolveIOSKey(key: string): IOSKeyAction {
  const normalized = key.trim().toLowerCase();
  const button = Object.hasOwn(IOS_BUTTON_MAP, normalized) ? IOS_BUTTON_MAP[normalized] : undefined;
  if (button) {
    return { kind: "button", button };
  }
  const text = Object.hasOwn(IOS_TEXT_KEY_MAP, normalized)
    ? IOS_TEXT_KEY_MAP[normalized]
    : undefined;
  if (text !== undefined) {
    return { kind: "text", text };
  }
  throw new Error(
    `Unsupported key "${key}" on iOS. Supported keys: Enter, Tab, Backspace, Space, home, volumeUp, volumeDown.`,
  );
}

/** Resolve a key name or raw numeric keycode string to an Android KeyEvent keycode, or throw if unsupported. */
export function resolveAndroidKeyCode(key: string): number {
  const trimmed = key.trim();
  const normalized = trimmed.toLowerCase();
  const mapped = Object.hasOwn(ANDROID_KEYCODE_MAP, normalized)
    ? ANDROID_KEYCODE_MAP[normalized]
    : undefined;
  if (mapped !== undefined) {
    return mapped;
  }
  if (/^\d+$/.test(trimmed)) {
    const code = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(code) && code > 0) {
      return code;
    }
  }
  throw new Error(
    `Unsupported key "${key}" on Android. Supported keys: Enter, Tab, Backspace, Delete, Space, Escape, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, home, back, power, volumeUp, volumeDown, or a positive numeric Android keycode.`,
  );
}
