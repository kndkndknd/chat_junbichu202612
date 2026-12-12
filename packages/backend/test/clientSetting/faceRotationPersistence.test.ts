import { beforeEach, describe, expect, test } from "vitest";
import {
  faceRotationKey,
  getPersistedFaceRotation,
  persistFaceRotation,
} from "../../src/clientSetting/faceRotationPersistence";
import { clientState } from "../../src/state";

const clearSaved = () => {
  for (const key of Object.keys(clientState.faceRotationCommand ?? {})) {
    delete clientState.faceRotationCommand![key];
  }
};

describe("faceRotationPersistence", () => {
  beforeEach(() => clearSaved());

  test("deviceId がある場合は端末ID + URL パスのキーを使う", () => {
    const legacy = faceRotationKey("10.0.0.1", "/face");
    const device = faceRotationKey("10.0.0.1", "/face", "device-a");

    expect(device).not.toBe(legacy);
    expect(JSON.parse(device)).toEqual(["device", "device-a", "/face"]);
  });

  test("同じ IP / URL パスでも端末IDが違えば別の保存値になる", () => {
    clientState.faceRotationCommand![
      faceRotationKey("10.0.0.1", "/face", "device-a")
    ] = 90;
    clientState.faceRotationCommand![
      faceRotationKey("10.0.0.1", "/face", "device-b")
    ] = 270;

    expect(
      getPersistedFaceRotation("10.0.0.1", "/face", 0, "device-a"),
    ).toBe(90);
    expect(
      getPersistedFaceRotation("10.0.0.1", "/face", 0, "device-b"),
    ).toBe(270);
    expect(
      getPersistedFaceRotation("10.0.0.1", "/face", 0, "device-c"),
    ).toBe(0);
  });

  test("端末IDの保存値が旧 IP + パスキーより優先される", () => {
    clientState.faceRotationCommand![faceRotationKey("10.0.0.1", "/1")] = 90;
    clientState.faceRotationCommand![
      faceRotationKey("10.0.0.1", "/1", "device-a")
    ] = 270;

    expect(getPersistedFaceRotation("10.0.0.1", "/1", 0, "device-a")).toBe(
      270,
    );
  });

  test("端末IDの保存値がなければ旧 IP + パスキーを初回だけ参照する", () => {
    clientState.faceRotationCommand![faceRotationKey("10.0.0.1", "/1")] = 90;

    expect(getPersistedFaceRotation("10.0.0.1", "/1", 0, "device-a")).toBe(90);
  });

  test("保存値が 0 / 90 / 270 以外なら既定値を使う", () => {
    (clientState.faceRotationCommand as Record<string, unknown>)[
      faceRotationKey("10.0.0.1", "/1", "device-a")
    ] = 180;

    expect(getPersistedFaceRotation("10.0.0.1", "/1", 0, "device-a")).toBe(0);
  });

  test("persistFaceRotation は deviceId 付きのキーへ保存する", () => {
    persistFaceRotation({
      ipAddress: "10.0.0.1",
      urlPathName: "/face",
      deviceId: "device-a",
      faceRotation: 270,
    });

    expect(
      clientState.faceRotationCommand![
        faceRotationKey("10.0.0.1", "/face", "device-a")
      ],
    ).toBe(270);
    expect(
      clientState.faceRotationCommand![faceRotationKey("10.0.0.1", "/face")],
    ).toBeUndefined();
  });

  test("deviceId が無い場合は従来の IP + URL パスキーへ保存する", () => {
    persistFaceRotation({
      ipAddress: "10.0.0.1",
      urlPathName: "/1",
      faceRotation: 90,
    });

    expect(
      clientState.faceRotationCommand![faceRotationKey("10.0.0.1", "/1")],
    ).toBe(90);
  });

  test("faceRotation が未設定なら 0 を保存する", () => {
    persistFaceRotation({
      ipAddress: "10.0.0.1",
      urlPathName: "/1",
    });

    expect(
      clientState.faceRotationCommand![faceRotationKey("10.0.0.1", "/1")],
    ).toBe(0);
  });
});
