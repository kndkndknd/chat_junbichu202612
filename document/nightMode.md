# ナイトモード

全端末を夜間の待機状態にするモード。顔認識・シナリオ・タイムラプスを止め、
画面を暗転し、音声出力をミュートする。`itsuki` ブランチにあった実装を
現行の raw WebSocket / `SocketFacade` 構成へ移植したもの。

## 動作

| 対象 | ナイトモード ON | OFF（解除） |
| --- | --- | --- |
| 顔認識 | 全端末を `facedetection: false` にし、元の設定を保存。`FACEDETECT` コマンドでも ON にできない | 保存した設定へ復元 |
| シナリオ | `stopScenarioItsuki()` と `stopAllScenarioTimers()` | 自動再開はしない |
| ストリーム / 録画 | `execStop("", "ALL")` で手動開始分も停止 | 自動再開はしない |
| WebRTC 通話 | サーバ側で `endWebRtcCall("nightMode")`。フロントも送信トラックを無効化 | 通話の自動再開はしない。解除時にトラックを再有効化 |
| タイムラプス | 常時記録しない（`timelapseFromServer` は送るが録画には影響しない） | 同左 |
| 画面 | `blackFromServer` で全画面黒オーバーレイ | `blackOffFromServer` で解除 |
| 音声 | `masterMuteFromServer` で最終出力を 0 | `masterUnmuteFromServer` で解除 |

- ナイトモード中に接続した端末には `applyNightModeToClient()` で個別に
  顔認識 OFF・暗転・ミュートを適用する。解除時はその端末の元の顔認識設定へ戻す。
- ナイトモード中の `FACEDETECT` は受け付けず、`facedetection: false` を維持する
  （`FACEDETECT false (night mode)` を返す）。保存済みの設定は変更しないため、
  解除時はナイトモード前の ON/OFF に戻る。
- Web Audio は `masterPanner → nightModeGain → muteGain → destination` の順で、
  ナイトモード専用の `nightModeGain` を 0 にする。通常の `MUTE` / `MASTER` 音量とは独立。
- `speechSynthesis` は `flagState.nightMode` で停止する。WebRTC は受信音声のミュートだけでなく、
  サーバ側で通話を終了し、送信トラックも無効化する。
- 暗転中にキー入力すると、その端末だけ暗転を解除できる（`/counter` を除く）。
  音声のミュートは解除されない。

## 自動スケジュール

`packages/backend/src/nightMode/nightModeSchedule.ts`

- 1分ごとに現在時刻を判定する。
- 基本の ON ウィンドウは **19:00〜翌11:00**。
- **月曜は基本ルールの境界を発火しない**。日曜19:00の ON は月曜中維持され、火曜11:00に OFF になる。
- サーバ起動時にウィンドウ内（または月曜）なら即 ON。
- 手動で ON/OFF した場合、スケジューラの次回境界まではその状態を維持する
  （手動状態は Redis 等へ永続化しない。再起動時は時刻から再判定する）。

### 日時指定の追加 ON 区間

`config/nightModeOverrides.json`（`NIGHT_MODE_OVERRIDES_PATH` で変更可。相対パスは
リポジトリ直下基準）の `overrides` に ON 区間を列挙すると、基本ルールに
加えてその区間を ON にする。区間内は通常ウィンドウ外でも ON、区間の終了時刻では
基本ルールが ON を維持していても強制 OFF になる（終了後は次の通常 ON 開始まで OFF）。
設定変更はサーバ再起動で反映する。

```json
{
  "overrides": [
    {
      "start": "2026-12-14T19:00:00+09:00",
      "end": "2026-12-16T11:00:00+09:00"
    },
    {
      "start": "2026-12-20T18:00:00+09:00",
      "end": "2026-12-22T11:00:00+09:00"
    }
  ]
}
```

- 区間は `start <= now < end`。`start` / `end` は ISO 8601（`+09:00` 推奨）。
- 重複する区間も指定できる。不正な項目は警告を出して読み飛ばす。
- ファイルがない場合は警告を出し、区間なしで動作する。
- JSON が壊れている、ルート形状が不正、項目が不正な場合は警告／エラーを出し、
  読み込めた項目だけで動作する。読み込み結果は `GET /api/nightmode` の
  `overrides`（`path` / `loaded` / `skipped` / `error`）で確認できる。
- 上記設定では、12/14 19:00〜12/16 11:00（12/15 終日を含む）と
  12/20 18:00〜12/22 11:00 が ON になる。12/21 は終日 ON のまま、
  12/22 は 11:00〜19:00 だけ OFF になる。
- 12/14 は基本ルールの月曜終日維持により、実際には 12/13 19:00 から ON のまま
  12/16 11:00 まで継続する。

## 手動 API

```http
POST /api/nightmode
Content-Type: application/json

{ "value": true }
```

- `value: true` で ON、`false` で OFF。
- レスポンス: `{ "success": true, "nightmode": <boolean> }`
- `value` が boolean でない場合は 400。

### 状態確認

```http
GET /api/nightmode
```

```json
{
  "success": true,
  "nightmode": false,
  "overrides": {
    "path": "/path/to/config/nightModeOverrides.json",
    "loaded": 2,
    "skipped": 0,
    "error": null
  }
}
```

- `overrides` は直近の `loadNightModeOverrides()` の結果。
- `error` はファイル不在、JSON 破損、ルート形状不正のときにメッセージが入る。
  不正な項目は `skipped` に件数が入り、読み込めた項目だけで動作する。

## コマンド

| コマンド | 動作 |
| --- | --- |
| `NIGHTMODE` | ナイトモード ON |
| `MORNINGMODE` | ナイトモード OFF |

コマンドは `receiveEnter` → `execEnter` で処理する。ナイトモード中は画面が暗転するため、
コマンド入力自体が見えない場合がある。その場合は HTTP API を使う。

## WebSocket イベント

server → client:

| イベント | 動作 |
| --- | --- |
| `blackFromServer` | 全画面黒オーバーレイを表示 |
| `blackOffFromServer` | オーバーレイを非表示 |
| `masterMuteFromServer` | `nightModeGain` を 0 に |
| `masterUnmuteFromServer` | `nightModeGain` を 1 に |

`timelapseFromServer` は既存のイベントをそのまま使う。

## 実装ファイル

| ファイル | 役割 |
| --- | --- |
| `packages/backend/src/nightMode/nightMode.ts` | ON/OFF、顔認識の保存・復元、新規接続端末への適用 |
| `packages/backend/src/nightMode/nightModeSchedule.ts` | 19:00〜11:00 の自動スケジューラと日時指定区間 |
| `config/nightModeOverrides.json` | 日時指定の追加 ON 区間（`NIGHT_MODE_OVERRIDES_PATH` で変更可） |
| `packages/backend/src/socket/ioEmit.ts` | `blackModeEmit` / `masterMuteEmit` |
| `packages/backend/src/socket/wsServer.ts` | 接続時の `applyNightModeToClient()` |
| `packages/backend/src/app.ts` | `GET` / `POST /api/nightmode` と起動時のスケジューラ開始 |
| `packages/frontend/src/nightAudio.ts` | `nightModeGain` の制御と ON/OFF リスナー |
| `packages/frontend/src/blackMode.ts` | 全画面黒オーバーレイ |
| `packages/frontend/src/socket.ts` | サーバイベントの受信 |
| `packages/frontend/src/webaudio/init/initAudio.ts` | `nightModeGain` の生成・接続 |

## テスト

- `packages/backend/test/nightMode/nightMode.test.ts`
- `packages/backend/test/nightMode/nightModeSchedule.test.ts`
- `packages/backend/test/cmd/execEnter.test.ts`（ナイトモード中の `FACEDETECT` 拒否）
- `packages/backend/test/socket/ioEmit/nightModeEmit.test.ts`
- `packages/frontend/test/nightAudio.test.ts`
