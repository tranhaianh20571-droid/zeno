import { describe, expect, it } from "vitest";
import {
  isValidCuaGlobalShortcut,
  normalizeCuaShortcutAccelerator,
  resolveCuaPaletteKeyMatch,
  resolveCuaPaletteShortcut,
} from "@zcode/shared";
import { recordCuaShortcutEvent } from "./bindings.js";

describe("CUA shortcut normalization and recording", () => {
  it("normalizes Electron accelerators and rejects multi-key chains with spaces", () => {
    expect(normalizeCuaShortcutAccelerator("Alt+Shift+Space")).toBe("Alt+Shift+Space");
    expect(normalizeCuaShortcutAccelerator("alt+b")).toBe("Alt+B");
    expect(normalizeCuaShortcutAccelerator("ctrl z x")).toBeNull();
    expect(normalizeCuaShortcutAccelerator("ctrl+z+x")).toBeNull();
    expect(normalizeCuaShortcutAccelerator("Ctrl+Shift+b")).toBe("Ctrl+Shift+B");
  });

  it("validates global vs palette shortcuts with safe fallbacks", () => {
    expect(isValidCuaGlobalShortcut("Alt+Shift+Space")).toBe(true);
    expect(isValidCuaGlobalShortcut("F9")).toBe(true);
    expect(isValidCuaGlobalShortcut("B")).toBe(false);
    expect(resolveCuaPaletteShortcut("ctrl z x")).toBe("B");
    expect(resolveCuaPaletteShortcut("v")).toBe("V");
    expect(resolveCuaPaletteShortcut("Ctrl+P")).toBe("Ctrl+P");
    expect(resolveCuaPaletteKeyMatch("Ctrl+Shift+B")).toEqual({
      key: "b",
      ctrl: true,
      alt: false,
      shift: true,
    });
  });

  it("records a single keydown into one chord without multi-key concatenation", () => {
    expect(
      recordCuaShortcutEvent({ key: "Shift", code: "ShiftLeft", shiftKey: true }, "global"),
    ).toEqual({ kind: "pending" });
    expect(
      recordCuaShortcutEvent(
        { key: " ", code: "Space", altKey: true, shiftKey: true },
        "global",
      ),
    ).toEqual({ kind: "binding", binding: "Alt+Shift+Space" });
    expect(
      recordCuaShortcutEvent({ key: "z", code: "KeyZ", ctrlKey: true }, "global"),
    ).toEqual({ kind: "binding", binding: "Ctrl+Z" });
    // 裸字母在全局快捷键中被拒绝（防止吞打字），在调色面板快捷键中允许
    expect(recordCuaShortcutEvent({ key: "v", code: "KeyV" }, "global").kind).toBe("invalid");
    expect(recordCuaShortcutEvent({ key: "v", code: "KeyV" }, "palette")).toEqual({
      kind: "binding",
      binding: "V",
    });
  });
});
