// ナイトモードの自動スケジューラ。
// 基本ルール: 毎日 19:00 に enableNightMode()、翌 11:00 に disableNightMode() を実行する。
// 月曜は enable/disable とも発火しない。これにより日曜 19:00 の ON は月曜中ずっと
// 維持され、火曜 11:00 で初めて OFF になる（= 日曜19時〜火曜11時が ON）。
// 追加ルール: config/nightModeOverrides.json に列挙した日時区間を ON として扱う。
// 区間の終了時刻では、基本ルールが ON を維持していても強制的に OFF にする。
// 1 分ごとに現在時刻を判定し、境界で 1 回だけ enable/disable を発火させる
// （tick 取りこぼしや再起動に強い）。
import * as fs from "fs";
import { disableNightMode, enableNightMode } from "./nightMode";

// 日時指定の追加 ON 区間。start 以上 end 未満を ON とする（epoch ms）。
export type NightModeOverride = {
  start: number;
  end: number;
};

// config の読み込み結果。GET /api/nightmode で公開する。
export type NightModeOverridesStatus = {
  path: string | null;
  loaded: number;
  skipped: number;
  error: string | null;
};

type NightModeOverridesParseResult = {
  overrides: NightModeOverride[];
  skipped: number;
  error: string | null;
};

// ナイトモードの ON ウィンドウ: 19:00 以降、または 11:00 より前（深夜をまたぐ）。
export const isNightWindow = (now: Date): boolean => {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = 19 * 60; // 19:00
  const end = 11 * 60; // 11:00
  return minutes >= start || minutes < end;
};

const isMonday = (now: Date): boolean => now.getDay() === 1;

const isInOverride = (
  nowMs: number,
  overrides: NightModeOverride[]
): boolean => overrides.some((o) => nowMs >= o.start && nowMs < o.end);

// 基本ルールで ON が継続している区間の開始時刻。月曜と火曜午前は、月曜19:00の
// ウィンドウがスキップされるため日曜19:00まで遡る。
const getBaseOnStart = (now: Date): number | null => {
  const day = now.getDay();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const at = (date: Date, hour: number): number => {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    d.setHours(hour, 0, 0, 0);
    return d.getTime();
  };

  if (day === 1) {
    const sunday = new Date(now);
    sunday.setDate(sunday.getDate() - 1);
    return at(sunday, 19);
  }
  // 火曜午前は、月曜19:00からではなく日曜19:00からの継続区間に入る。
  if (day === 2 && minutes < 11 * 60) {
    const sunday = new Date(now);
    sunday.setDate(sunday.getDate() - 2);
    return at(sunday, 19);
  }
  if (minutes < 11 * 60) {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    return at(yesterday, 19);
  }
  if (minutes >= 19 * 60) {
    return at(now, 19);
  }
  return null;
};

const getLatestOverrideEnd = (
  nowMs: number,
  overrides: NightModeOverride[]
): number | null => {
  let latest: number | null = null;
  for (const o of overrides) {
    if (o.end <= nowMs && (latest === null || o.end > latest)) {
      latest = o.end;
    }
  }
  return latest;
};

// 日時指定区間の終了後か。基本ルールが月曜終日の ON を維持する場合でも、
// 指定区間の終了時刻を優先して OFF にするための判定。
const isAfterOverrideEnd = (
  now: Date,
  overrides: NightModeOverride[]
): boolean => {
  const baseOnStart = getBaseOnStart(now);
  if (baseOnStart === null) return false;
  const latestEnd = getLatestOverrideEnd(now.getTime(), overrides);
  return latestEnd !== null && latestEnd > baseOnStart;
};

// 現在時刻のナイトモード状態を一箇所で判定する。
// 起動時は shouldBeOn を使い、tick は hold を見て状態を据え置く。
export type NightModeScheduleDecision = {
  shouldBeOn: boolean;
  // true のとき tick は enable/disable を発火しない（月曜の基本ルール据え置き）。
  hold: boolean;
};

export const resolveNightModeState = (
  now: Date,
  overrides: NightModeOverride[]
): NightModeScheduleDecision => {
  if (isInOverride(now.getTime(), overrides)) {
    return { shouldBeOn: true, hold: false };
  }
  if (isAfterOverrideEnd(now, overrides)) {
    return { shouldBeOn: false, hold: false };
  }
  if (isMonday(now)) {
    // 日曜19:00からの ON を月曜終日維持する。
    return { shouldBeOn: true, hold: true };
  }
  return { shouldBeOn: isNightWindow(now), hold: false };
};

// 起動時の初期状態。日時指定区間内なら ON、区間終了後は基本ルールより優先して OFF。
export const isNightModeScheduledAt = (
  now: Date,
  overrides: NightModeOverride[] = []
): boolean => resolveNightModeState(now, overrides).shouldBeOn;

let scheduleTimer: NodeJS.Timeout | null = null;
// 直近にスケジューラが意図しているナイトモードの状態。境界の検出に使う。
let scheduledNightOn = false;
// startNightModeSchedule() で読み込んだ日時指定区間。
let scheduleOverrides: NightModeOverride[] = [];
// loadNightModeOverrides() の直近の結果。
let overridesStatus: NightModeOverridesStatus = {
  path: null,
  loaded: 0,
  skipped: 0,
  error: null,
};

// 1 tick 分の判定。境界でだけ enable/disable を発火する。
// 月曜は日時指定区間の開始/終了がない限り状態を据え置く。
export const tickNightModeSchedule = (
  now: Date,
  overrides: NightModeOverride[] = scheduleOverrides
): void => {
  const decision = resolveNightModeState(now, overrides);
  if (decision.hold) return;

  if (decision.shouldBeOn && !scheduledNightOn) {
    enableNightMode();
    scheduledNightOn = true;
  } else if (!decision.shouldBeOn && scheduledNightOn) {
    disableNightMode();
    scheduledNightOn = false;
  }
};

// config/nightModeOverrides.json を読み込む。
// 失敗や不正な項目は警告を出し、結果を overridesStatus に残す（GET /api/nightmode で確認できる）。
export const loadNightModeOverrides = (
  configPath: string
): NightModeOverride[] => {
  try {
    if (!fs.existsSync(configPath)) {
      overridesStatus = {
        path: configPath,
        loaded: 0,
        skipped: 0,
        error: "overrides file not found",
      };
      console.warn(
        "[nightModeSchedule] overrides file not found:",
        configPath
      );
      return [];
    }
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const parsed = parseNightModeOverridesDetailed(raw);
    overridesStatus = {
      path: configPath,
      loaded: parsed.overrides.length,
      skipped: parsed.skipped,
      error: parsed.error,
    };
    if (parsed.error !== null) {
      console.error(
        "[nightModeSchedule] invalid overrides file:",
        configPath,
        parsed.error
      );
    } else {
      console.log(
        "[nightModeSchedule] loaded overrides:",
        parsed.overrides.length,
        parsed.skipped > 0 ? `(skipped ${parsed.skipped})` : "",
        parsed.overrides.map(
          (o) =>
            `${new Date(o.start).toISOString()} - ${new Date(o.end).toISOString()}`
        )
      );
    }
    return parsed.overrides;
  } catch (error) {
    overridesStatus = {
      path: configPath,
      loaded: 0,
      skipped: 0,
      error: error instanceof Error ? error.message : String(error),
    };
    console.error(
      "[nightModeSchedule] failed to load overrides:",
      configPath,
      error
    );
    return [];
  }
};

// 直近の loadNightModeOverrides() の結果。
export const getNightModeOverridesStatus = (): NightModeOverridesStatus => ({
  ...overridesStatus,
});

// { "overrides": [{ "start": ISO8601, "end": ISO8601 }] } を検証して数値区間へ変換する。
export const parseNightModeOverrides = (raw: unknown): NightModeOverride[] =>
  parseNightModeOverridesDetailed(raw).overrides;

const parseNightModeOverridesDetailed = (
  raw: unknown
): NightModeOverridesParseResult => {
  const entries = Array.isArray(raw)
    ? raw
    : raw &&
      typeof raw === "object" &&
      Array.isArray((raw as { overrides?: unknown }).overrides)
    ? (raw as { overrides: unknown[] }).overrides
    : null;

  if (entries === null) {
    const error = "overrides must be an array or { overrides: [...] }";
    console.warn(`[nightModeSchedule] ${error}`);
    return { overrides: [], skipped: 0, error };
  }

  const overrides: NightModeOverride[] = [];
  let skipped = 0;
  entries.forEach((entry, index) => {
    const e = entry as { start?: unknown; end?: unknown } | null;
    const startRaw = e?.start;
    const endRaw = e?.end;
    const start = typeof startRaw === "string" ? Date.parse(startRaw) : NaN;
    const end = typeof endRaw === "string" ? Date.parse(endRaw) : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      skipped++;
      console.warn(
        `[nightModeSchedule] skip invalid override #${index}:`,
        entry
      );
      return;
    }
    overrides.push({ start, end });
  });
  overrides.sort((a, b) => a.start - b.start);
  return { overrides, skipped, error: null };
};

export const startNightModeSchedule = (
  overrides: NightModeOverride[] = []
): void => {
  if (scheduleTimer !== null) return;
  scheduleOverrides = overrides;

  // 起動時点で日時指定区間内、夜間ウィンドウ内（または月曜）なら即 ON。
  // 指定区間の終了後は、月曜終日でも OFF のままにする。
  const startNow = new Date();
  scheduledNightOn = isNightModeScheduledAt(startNow, scheduleOverrides);
  console.log(
    "[nightModeSchedule] start, initial nightOn =",
    scheduledNightOn,
    "overrides =",
    scheduleOverrides.length
  );
  if (scheduledNightOn) {
    enableNightMode();
  }

  scheduleTimer = setInterval(
    () => tickNightModeSchedule(new Date()),
    60 * 1000
  );
};

export const stopNightModeSchedule = (): void => {
  if (scheduleTimer !== null) {
    clearInterval(scheduleTimer);
    scheduleTimer = null;
  }
};
