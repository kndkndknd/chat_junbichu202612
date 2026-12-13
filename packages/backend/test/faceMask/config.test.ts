import { describe, expect, test } from "vitest";
import { loadFaceMaskConfig } from "../../src/faceMask/config";

describe("loadFaceMaskConfig", () => {
  test("追加設定の既定値", () => {
    const config = loadFaceMaskConfig({});

    expect(config.statusRetention).toBe(200);
    expect(config.rotationAuto).toBe(true);
    expect(config.wireframeEnabled).toBe(false);
    expect(config.backfillEnabled).toBe(false);
    expect(config.backfillBatch).toBe(100);
  });

  test("環境変数から追加設定を読み出す", () => {
    const config = loadFaceMaskConfig({
      FACE_MASK_STATUS_RETENTION: "50",
      FACE_MASK_ROTATION_AUTO: "false",
      FACE_MASK_WIREFRAME_ENABLED: "true",
      FACE_MASK_BACKFILL_ENABLED: "true",
      FACE_MASK_BACKFILL_BATCH: "25",
    });

    expect(config.statusRetention).toBe(50);
    expect(config.rotationAuto).toBe(false);
    expect(config.wireframeEnabled).toBe(true);
    expect(config.backfillEnabled).toBe(true);
    expect(config.backfillBatch).toBe(25);
  });

  test("不正な数値は既定値にフォールバックする", () => {
    const config = loadFaceMaskConfig({
      FACE_MASK_STATUS_RETENTION: "0",
      FACE_MASK_BACKFILL_BATCH: "-1",
    });

    expect(config.statusRetention).toBe(200);
    expect(config.backfillBatch).toBe(100);
  });

  test("JPEG品質は1〜100にclampする", () => {
    expect(
      loadFaceMaskConfig({ FACE_MASK_JPEG_QUALITY: "150" }).jpegQuality,
    ).toBe(100);
    expect(
      loadFaceMaskConfig({ FACE_MASK_JPEG_QUALITY: "1" }).jpegQuality,
    ).toBe(1);
    expect(
      loadFaceMaskConfig({ FACE_MASK_JPEG_QUALITY: "0" }).jpegQuality,
    ).toBe(90);
  });
});
