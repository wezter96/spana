import { describe, expect, test } from "bun:test";
import { parseAgentSimHierarchy, parseAgentSimSnapshot } from "./snapshot.js";

describe("parseAgentSimSnapshot", () => {
  test("maps roles, secure text fields, states, text, and bounds", () => {
    expect(
      parseAgentSimSnapshot(
        JSON.stringify({
          elements: [
            {
              frame: [1.4, 2.6, 30.5, 40.4],
              role: "textfield",
              states: ["secure", "disabled"],
              id: "login-password",
              label: "Password",
              value: "secret",
            },
            {
              frame: [0, 0, 10, 10],
              role: "button",
              states: [],
              label: "Save",
            },
          ],
        }),
      ),
    ).toEqual([
      {
        id: "login-password",
        text: "secret",
        value: "secret",
        accessibilityLabel: "Password",
        elementType: "XCUIElementTypeSecureTextField",
        bounds: { x: 1, y: 3, width: 31, height: 40 },
        enabled: false,
        visible: true,
        clickable: true,
      },
      {
        text: "Save",
        accessibilityLabel: "Save",
        elementType: "XCUIElementTypeButton",
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
        visible: true,
        clickable: true,
      },
    ]);
  });

  test("ignores malformed snapshots and items without throwing", () => {
    expect(parseAgentSimSnapshot("not json")).toEqual([]);
    expect(
      parseAgentSimSnapshot(
        JSON.stringify({
          elements: [null, { frame: [0, 0] }, { frame: [0, 0, 1, 1], role: 9 }, "bad"],
        }),
      ),
    ).toEqual([
      {
        elementType: undefined,
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        enabled: true,
        visible: true,
        clickable: false,
      },
    ]);
  });

  test("sanitizes non-finite coordinates and clamps negative dimensions", () => {
    expect(
      parseAgentSimSnapshot(
        '{"elements":[{"frame":[0,0,-5,-2],"role":"button"},{"frame":[1e999,0,10,10],"role":"button"}]}',
      ),
    ).toEqual([
      {
        elementType: "XCUIElementTypeButton",
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        enabled: true,
        visible: false,
        clickable: true,
      },
      {
        elementType: "XCUIElementTypeButton",
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
        visible: true,
        clickable: true,
      },
    ]);
  });
});

describe("parseAgentSimHierarchy", () => {
  test("wraps elements in an application root sized to their maximum extent", () => {
    expect(
      parseAgentSimHierarchy(
        JSON.stringify({
          elements: [
            { frame: [10, 20, 30, 40], role: "button" },
            { frame: [100, 50, 20, 30], role: "text" },
          ],
        }),
      ),
    ).toEqual({
      elementType: "XCUIElementTypeApplication",
      bounds: { x: 0, y: 0, width: 120, height: 80 },
      visible: true,
      children: [
        {
          elementType: "XCUIElementTypeButton",
          bounds: { x: 10, y: 20, width: 30, height: 40 },
          enabled: true,
          visible: true,
          clickable: true,
        },
        {
          elementType: "XCUIElementTypeStaticText",
          bounds: { x: 100, y: 50, width: 20, height: 30 },
          enabled: true,
          visible: true,
          clickable: false,
        },
      ],
    });
  });
});
