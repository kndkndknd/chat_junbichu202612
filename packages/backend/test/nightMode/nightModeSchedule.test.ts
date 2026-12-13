import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const mocks = vi.hoisted(() => ({
  enableNightMode: vi.fn(),
  disableNightMode: vi.fn(),
}));

vi.mock("../../src/nightMode/nightMode", () => ({
  enableNightMode: mocks.enableNightMode,
  disableNightMode: mocks.disableNightMode,
}));

const importSchedule = () =>
  import("../../src/nightMode/nightModeSchedule");

type LocalDateArgs = [number, number, number, number, number];

// テストはタイムゾーンに依存しないよう、設定区間と現在時刻を同じローカル時刻で作る。
const interval = (start: LocalDateArgs, end: LocalDateArgs) => ({
  start: new Date(...start).getTime(),
  end: new Date(...end).getTime(),
});

const overridesA = [
  interval([2026, 11, 14, 19, 0], [2026, 11, 16, 11, 0]),
];
const overridesB = [
  interval([2026, 11, 20, 18, 0], [2026, 11, 21, 11, 0]),
];

const tempDirs: string[] = [];

const writeOverridesFile = (content: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "night-mode-overrides-"));
  tempDirs.push(dir);
  const file = path.join(dir, "nightModeOverrides.json");
  fs.writeFileSync(file, content);
  return file;
};

describe("nightModeSchedule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("19:00 以降または 11:00 より前を夜間ウィンドウとする", async () => {
    const { isNightWindow } = await importSchedule();

    expect(isNightWindow(new Date(2026, 5, 2, 18, 59))).toBe(false);
    expect(isNightWindow(new Date(2026, 5, 2, 19, 0))).toBe(true);
    expect(isNightWindow(new Date(2026, 5, 2, 23, 59))).toBe(true);
    expect(isNightWindow(new Date(2026, 5, 3, 0, 0))).toBe(true);
    expect(isNightWindow(new Date(2026, 5, 3, 10, 59))).toBe(true);
    expect(isNightWindow(new Date(2026, 5, 3, 11, 0))).toBe(false);
  });

  it("月曜は基本ルールを据え置き、日時指定区間の境界だけを反映する", async () => {
    const { resolveNightModeState } = await importSchedule();

    // 2026-06-01 は月曜日。基本ルールでは状態を変更しない（hold）。
    expect(
      resolveNightModeState(new Date(2026, 5, 1, 20, 0), []),
    ).toEqual({ shouldBeOn: true, hold: true });

    // 月曜でも日時指定区間内なら ON にし、hold しない。
    expect(
      resolveNightModeState(new Date(2026, 11, 14, 20, 0), overridesA),
    ).toEqual({ shouldBeOn: true, hold: false });

    // 平日の通常ウィンドウは ON/OFF をそのまま返す。
    expect(
      resolveNightModeState(new Date(2026, 5, 2, 20, 0), []),
    ).toEqual({ shouldBeOn: true, hold: false });
    expect(
      resolveNightModeState(new Date(2026, 5, 2, 12, 0), []),
    ).toEqual({ shouldBeOn: false, hold: false });
  });

  it("ウィンドウ境界で 1 回だけ有効化・解除し、月曜は状態を据え置く", async () => {
    const { tickNightModeSchedule } = await importSchedule();

    // 月曜 19:00 は発火しない。
    tickNightModeSchedule(new Date(2026, 5, 1, 19, 0));
    expect(mocks.enableNightMode).not.toHaveBeenCalled();

    // 火曜 19:00 で ON、同じウィンドウ内では再発火しない。
    tickNightModeSchedule(new Date(2026, 5, 2, 19, 0));
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);
    tickNightModeSchedule(new Date(2026, 5, 2, 20, 0));
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    // 水曜 11:00 で OFF、以後は再発火しない。
    tickNightModeSchedule(new Date(2026, 5, 3, 11, 0));
    expect(mocks.disableNightMode).toHaveBeenCalledTimes(1);
    tickNightModeSchedule(new Date(2026, 5, 3, 12, 0));
    expect(mocks.disableNightMode).toHaveBeenCalledTimes(1);
  });

  it("日時指定区間内は通常ウィンドウ外でも ON にする", async () => {
    const { isNightModeScheduledAt } = await importSchedule();

    // 12/15 (火) 12:00 は基本ルールでは OFF、指定区間では ON。
    const duringA = new Date(2026, 11, 15, 12, 0);
    expect(isNightModeScheduledAt(duringA, overridesA)).toBe(true);
    expect(isNightModeScheduledAt(duringA, [])).toBe(false);

    // 12/20 (日) 18:00 から ON、17:59 は OFF。
    expect(
      isNightModeScheduledAt(new Date(2026, 11, 20, 17, 59), overridesB)
    ).toBe(false);
    expect(
      isNightModeScheduledAt(new Date(2026, 11, 20, 18, 0), overridesB)
    ).toBe(true);

    // 12/16 (水) 11:00 で指定区間は終了する。
    expect(
      isNightModeScheduledAt(new Date(2026, 11, 16, 10, 59), overridesA)
    ).toBe(true);
    expect(
      isNightModeScheduledAt(new Date(2026, 11, 16, 11, 0), overridesA)
    ).toBe(false);
  });

  it("指定区間の終了時は月曜終日の ON より優先して OFF にし、次の通常 ON まで維持する", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 18, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule(overridesB);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    // 12/21 (月) 11:00 の指定区間終了で OFF。
    vi.setSystemTime(new Date(2026, 11, 21, 11, 0));
    vi.advanceTimersByTime(60 * 1000);
    expect(mocks.disableNightMode).toHaveBeenCalledTimes(1);

    // 月曜 19:00 は基本ルールでも発火しないため OFF のまま。
    vi.setSystemTime(new Date(2026, 11, 21, 19, 0));
    vi.advanceTimersByTime(60 * 1000);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    // 火曜午前も日曜19:00からの継続区間として OFF のまま。
    vi.setSystemTime(new Date(2026, 11, 22, 10, 0));
    vi.advanceTimersByTime(60 * 1000);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    // 火曜 19:00 から通常ルールで ON に戻る。
    vi.setSystemTime(new Date(2026, 11, 22, 19, 0));
    vi.advanceTimersByTime(60 * 1000);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(2);

    stopNightModeSchedule();
  });

  it("指定区間の終了後に起動した場合は、月曜でも OFF のままにする", async () => {
    vi.useFakeTimers();
    // 12/21 (月) 12:00。指定区間は 11:00 に終了済み。
    vi.setSystemTime(new Date(2026, 11, 21, 12, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule(overridesB);
    expect(mocks.enableNightMode).not.toHaveBeenCalled();

    stopNightModeSchedule();
  });

  it("指定区間内で起動した場合は即座に有効化する", async () => {
    vi.useFakeTimers();
    // 12/15 (火) 12:00。基本ルールでは OFF だが指定区間内。
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule(overridesA);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    stopNightModeSchedule();
  });

  it("夜間ウィンドウ内で起動した場合は即座に有効化し、1分ごとに判定する", async () => {
    vi.useFakeTimers();
    // 2026-06-02 20:00 (火曜) に起動。
    vi.setSystemTime(new Date(2026, 5, 2, 20, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule();

    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    // 翌 11:00 の tick で解除される。
    vi.setSystemTime(new Date(2026, 5, 3, 11, 0));
    vi.advanceTimersByTime(60 * 1000);
    expect(mocks.disableNightMode).toHaveBeenCalledTimes(1);

    stopNightModeSchedule();
  });

  it("月曜に起動した場合は基本ルールどおり即座に有効化する", async () => {
    vi.useFakeTimers();
    // 2026-12-14 (月) 12:00。
    vi.setSystemTime(new Date(2026, 11, 14, 12, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule([]);
    expect(mocks.enableNightMode).toHaveBeenCalledTimes(1);

    stopNightModeSchedule();
  });

  it("夜間ウィンドウ外で起動した場合は有効化しない", async () => {
    vi.useFakeTimers();
    // 2026-06-02 12:00 (火曜) に起動。
    vi.setSystemTime(new Date(2026, 5, 2, 12, 0));

    const { startNightModeSchedule, stopNightModeSchedule } =
      await importSchedule();
    startNightModeSchedule();

    expect(mocks.enableNightMode).not.toHaveBeenCalled();
    stopNightModeSchedule();
  });

  it("日時指定を検証し、不正な項目は警告して読み飛ばす", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { parseNightModeOverrides } = await importSchedule();

    const parsed = parseNightModeOverrides({
      overrides: [
        {
          start: "2026-12-14T19:00:00+09:00",
          end: "2026-12-16T11:00:00+09:00",
        },
        { start: "invalid", end: "2026-12-16T11:00:00+09:00" },
        {
          start: "2026-12-16T11:00:00+09:00",
          end: "2026-12-14T19:00:00+09:00",
        },
        { start: 1, end: 2 },
      ],
    });

    expect(parsed).toEqual([
      {
        start: Date.parse("2026-12-14T19:00:00+09:00"),
        end: Date.parse("2026-12-16T11:00:00+09:00"),
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("読み込んだ件数とスキップした不正項目を status に残す", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const file = writeOverridesFile(
      JSON.stringify({
        overrides: [
          {
            start: "2026-12-14T19:00:00+09:00",
            end: "2026-12-16T11:00:00+09:00",
          },
          { start: "invalid", end: "2026-12-16T11:00:00+09:00" },
        ],
      })
    );
    const { getNightModeOverridesStatus, loadNightModeOverrides } =
      await importSchedule();

    const overrides = loadNightModeOverrides(file);

    expect(overrides).toEqual([
      {
        start: Date.parse("2026-12-14T19:00:00+09:00"),
        end: Date.parse("2026-12-16T11:00:00+09:00"),
      },
    ]);
    expect(getNightModeOverridesStatus()).toEqual({
      path: file,
      loaded: 1,
      skipped: 1,
      error: null,
    });
    expect(warn).toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it("壊れた JSON は error として status に残す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeOverridesFile("{ not json");
    const { getNightModeOverridesStatus, loadNightModeOverrides } =
      await importSchedule();

    expect(loadNightModeOverrides(file)).toEqual([]);
    const status = getNightModeOverridesStatus();
    expect(status.path).toBe(file);
    expect(status.loaded).toBe(0);
    expect(status.skipped).toBe(0);
    expect(status.error).not.toBeNull();
    expect(error).toHaveBeenCalled();
  });

  it("設定のルート形状が不正なら error と警告を残す", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeOverridesFile(JSON.stringify({ overrides: "invalid" }));
    const { getNightModeOverridesStatus, loadNightModeOverrides } =
      await importSchedule();

    expect(loadNightModeOverrides(file)).toEqual([]);
    expect(getNightModeOverridesStatus()).toEqual({
      path: file,
      loaded: 0,
      skipped: 0,
      error: "overrides must be an array or { overrides: [...] }",
    });
    expect(warn).toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it("設定ファイルがなくても空の区間で動作し、status に error を残す", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { getNightModeOverridesStatus, loadNightModeOverrides } =
      await importSchedule();

    expect(
      loadNightModeOverrides("/nonexistent/nightModeOverrides.json")
    ).toEqual([]);
    expect(getNightModeOverridesStatus()).toEqual({
      path: "/nonexistent/nightModeOverrides.json",
      loaded: 0,
      skipped: 0,
      error: "overrides file not found",
    });
    expect(warn).toHaveBeenCalled();
  });
});
