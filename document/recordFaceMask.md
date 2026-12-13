# RECORD画像 顔白抜き / Linux sidecar 設計

- Status: **実装中（Phase 1〜4 + 状態API/CLI/health実装済み）**
- Date: 2026-12-12
- 対象:
  - `RECORD` / `REC` の PLAYBACK 録画
  - MongoDB `PLAYBACK` に退避済みの過去録画
- 関連ドキュメント:
  - [`recordEmit.md`](recordEmit.md)
  - [`redis.md`](redis.md)
  - [`faceDetect.md`](faceDetect.md)
  - [`removeFaceImageMode.md`](removeFaceImageMode.md)

この文書は設計と実装状況をまとめたもの。

## 実装状況（2026-12-12）

Phase 1〜4と状態API/CLI/healthを実装・検証済み。

- `services/face-mask/` を追加
  - Python 3.12 + MediaPipe Face Landmarker + OpenCV
  - `GET /health` / `POST /v1/mask`
  - モデルはDockerビルド時に取得し、SHA-256を検証
- `docker/docker-compose.yml` に `face-mask` サービスを追加
- `packages/backend/src/faceMask/` を追加
  - 設定、状態管理、sidecarクライアント、ジョブキュー
  - `recording` / `pending` / `processing` / `ready` / `failed`
  - 状態確認API `GET /api/face-mask/health`、
    `GET /api/face-mask/records`、
    `GET /api/face-mask/records/:recordIndex`、
    `POST /api/face-mask/records/:recordIndex/retry`
  - 状態一覧・health・手動リトライCLI `scripts/faceMaskStatus.ts`
- RECORD連携
  - `recordEmit` で `recording` を開始
  - `workletBufferFromClient` で `faceRotation` を保存し、チャンク到着を通知
  - 最後のチャンクから `FACE_MASK_SETTLE_MS` 後に処理
- 再生ブロック
  - `execStream` の明示index・ランダム・連続・timestamp再生で
    処理中の `recordIndex` を除外
  - `execStreamPreparation` は再生した場合だけ読み上げ
- Redis
  - `getEntriesByRecordIndex` / `updateVideoAt`（Lua CAS）
  - `buffStateType` に `faceRotation` / `faceMaskStatus` などを追加
- Mongo
  - `scripts/faceMaskBackfill.ts` を追加
  - `flushStreams` / `redisToMongo` / `mongoToRedis` で
    マスクフィールドを保持
- テスト
  - `pnpm -F backend build` 成功
  - バックエンド全テスト 109ファイル / 606テスト成功
  - 実Redisのコピーと実sidecarで30フレームの白抜きを確認
  - 実MongoのテストDBでバックフィルCLIを確認

残り:

- 本番環境変数の設定と運用確認
- 実運用でのCPU負荷・sidecar health監視の確認

---

## 0. 前提

ここでいう「RECORDした画像」は、`RECORD` / `REC` の30チャンク録画で
`streams:PLAYBACK:buff` に `recordIndex` 付きで保存される各JPEG
（`video` フィールド）を指す。

対象外:

- `MEDIARECORD` / `VIDEOBUFFER` の WebM 動画
- `CHAT` の最新フレーム
- `RECORD AS <name>`（`recordIndex` を持たない）
- `TIMELAPSE` の新規記録
- 音声の匿名化

`RECORD AS <name>` を対象にする場合は、録画セッションIDを別途導入する必要がある。

---

## 1. 目的と確定要件

RECORDしたJPEGを顔検出し、顔と判定された領域を白で塗りつぶす。
白抜き済みの画像をRedisとMongoDBへ上書きし、PLAYBACKでは白抜き済みの
フレームだけを再生する。

確定した要件:

| 項目 | 決定 |
| --- | --- |
| 利用目的 | PLAYBACKで白抜き済み画像を表示する |
| 実行環境 | バックエンドはLinux |
| 解像度 | 640×360を基本、最大720p（フルHDは仕様誤り） |
| 対象 | `PLAYBACK` のRECORD、およびMongoDBに退避済みの過去録画 |
| 処理開始 | RECORD終了後に自動で開始する |
| 処理中の再生 | 処理が完了するまで、その `recordIndex` はPLAYBACKの対象外 |
| 原本 | 上書きする。原本は残さない |
| 顔0件・検出失敗 | 元画像を残す（fail-open） |
| カメラ回転 | 90度・270度設置端末に対応する |
| 白抜き形状 | 顎輪郭と上部アーチに沿った白塗り |
| 複数顔 | 1フレーム内のすべての顔（最大8顔） |
| 実行基盤 | Docker ComposeのPython 3.12 sidecar |
| 障害時 | 60分処理できなければ元画像を再生可能にする（fail-open） |

「処理完了まで再生対象外」は、新規RECORDと、再生対象としてキューに積まれた
過去録画に適用する。未処理の過去録画は、`PLAYBACK <index>`などで
対象になった時点でキューに積み、その録画だけブロックする。

---

## 2. 現状

### 2.1 RECORDの保存形式

- フロントの `chatWorklet.ts` が `toBase64()` でJPEG Data URLを生成し、
  `workletBufferFromClient` に `video` として送る。
- `packages/backend/src/stream/audioWorklet/workletBufferFromClient.ts` は
  `source === "PLAYBACK"` のとき、`streamsRedis.push("PLAYBACK", ...)` で
  `recordIndex` 付きの `buffStateType` をRedisへ保存する。
- 1チャンクにつきJPEGは1枚。30チャンクで1録画セッションになる。
- `recordIndex` は `recordEmit` の呼び出し単位で採番され、全端末録画では
  同じ `recordIndex` を全端末が共有する。
- `PLAYBACK <index>` は `execStream` の `getPositionsByRecordIndex()` で
  同じ `recordIndex` のフレームをtimestamp昇順に再生する。

### 2.2 既存の顔白抜き

`packages/backend/src/removeFaceImage/` は macOS 専用である。

- `RemoveFaceImageService.status()` は `process.platform !== "darwin"` で
  `available: false` を返す。
- `maskImage()` はSwiftの `remove-faces image --stdio` を子プロセスで起動する。
- `POST /api/face-mask` は `chats:latest`（最新チャットフレーム）1枚だけを対象にしている。
- Linuxでは `REMOVE_FACE_BIN` を設定しても動作しない。

したがって、Linux向けの検出・白抜き処理を新設する必要がある。

### 2.3 Linuxでの技術選定

このリポジトリのNode.jsは **26.14**。`face-api.js` / `@tensorflow/tfjs-node` は
Node 14〜22向けとされており、Node 23以上は非対応とされている
（`@vladmandic/face-api` のREADME。実際のNode 26での動作は未確認）。
Nodeを下げるのは避ける。

採用候補:

| 方式 | 長所 | 課題 | 判定 |
| --- | --- | --- | --- |
| Python 3.12 + MediaPipe Face Landmarker sidecar | Linux公式サポート。478ランドマークで顎・顔輪郭が取れる。モデルはApache-2.0。常駐で高速 | Pythonサービスが増える | **採用** |
| Node + `onnxruntime-node` + 顔メッシュモデル | Nodeだけで完結 | 前処理・後処理・モデル選定・ライセンス確認の実装量が多い。Node 26での動作確認が必要 | 代替候補 |
| Node + `face-api.js` + `tfjs-node` | 既存フロントと同じモデル | Node 26非対応の可能性が高い。native buildも必要 | 不採用 |
| フロントのface-api.jsで座標だけ送る | サーバー検出不要 | 過去Mongoデータに座標がない。FACEDETECT OFF時や旧データに対応できない | 不採用 |

MediaPipe Face Landmarkerは、顔検出と478点の顔ランドマークを1つの
`face_landmarker.task`（約3.76MB、Apache-2.0）で提供する。
BlazeFaceで顔を検出し、FaceMesh V2でランドマークを出す。
個人識別は行わない。

---

## 3. 設計方針

- Node.jsが保存・状態・再生制御・Mongo更新を持つ。
- sidecarは画像を受け取り、白抜き済みJPEGを返すだけにする。
  Redis/Mongoにはアクセスしない。
- sidecarは `127.0.0.1` のみで待ち受け、公開ポートにしない。
- 新規RECORDは「録画終了 → デバウンス → 処理 → ready」の状態機械で管理する。
- 処理中は `recordIndex` 単位でPLAYBACKをブロックする。
- 原本は上書きする。顔0件・失敗時だけ元の `video` を変更しない。
- 過去録画はMongoバックフィルで処理し、復元時もマスク状態を維持する。
- `FACE_MASK_ENABLED=false` のときは状態を作らず、従来どおりPLAYBACKする。

---

## 4. 全体アーキテクチャ

```text
[ブラウザ]
   │ workletBufferFromClient
   │ video: data:image/jpeg;base64,...
   │ recordIndex, faceRotation
   ▼
[Node.js バックエンド]
   ├─ Redis streams:PLAYBACK:buff
   │    └─ buffStateType（video, audio, recordIndex, faceRotation, faceMask...）
   ├─ Redis facemask:PLAYBACK:status
   ├─ MongoDB PLAYBACK（退避済み過去録画）
   ├─ FaceMaskJobService
   │    ├─ 録画終了検知・デバウンス
   │    ├─ ジョブキュー・同時実行制御
   │    ├─ 再生ブロック判定
   │    ├─ Redis LSET / Mongo $set
   │    └─ Mongoバックフィル
   └─ HTTP 127.0.0.1:8091
        ▼
[face-mask sidecar]
   Python 3.12
   MediaPipe Face Landmarker
   OpenCV
   - モデルは起動時に1回ロード
   - 画像を受け取り、白抜き済みJPEGを返す
   - 画像は保持しない
```

sidecarを分離する理由:

- Node 26のnative ML依存を避けられる。
- Python 3.12をコンテナで固定でき、ホストのPython 3.15に依存しない。
- モデルロードを1回にできる。
- 検出精度・性能をNodeのデプロイと独立して調整できる。
- 障害時はsidecarだけ再起動できる。

---

## 5. 状態管理と再生ブロック

### 5.1 録画単位の状態

`recordIndex` 単位で状態を持つ。

| 状態 | 意味 | 再生 |
| --- | --- | --- |
| `recording` | RECORD中。チャンクを受信中 | 不可 |
| `pending` | 処理待ち。ジョブキューに入っている | 不可 |
| `processing` | sidecarで白抜き中 | 不可 |
| `ready` | 処理完了。顔0件・不正フレームなど一部失敗を含む | 可 |
| `failed` | 恒久エラーまたは `FACE_MASK_MAX_WAIT_MS` 超過。fail-openで元画像を残した | 可（手動リトライ可） |

`ready` と `failed` の違いは運用上の意味だけ。
どちらも「処理は終わったので再生してよい」状態とする。
ただし、どちらの状態でもエントリ自身の `faceMaskStatus` が
`masked` / `no_face` / `failed` でないフレームは再生しない。

### 5.2 Redisキー

```text
facemask:PLAYBACK:status   (hash)
  field: String(recordIndex)
  value: JSON
```

```json
{
  "status": "processing",
  "total": 30,
  "processed": 12,
  "masked": 10,
  "noFace": 2,
  "failedCount": 0,
  "rotation": 90,
  "rotationSource": "metadata",
  "lastChunkAt": 1760000005000,
  "startedAt": 1760000008000,
  "updatedAt": 1760000012000,
  "error": null
}
```

- `rotationSource` は `metadata` / `auto` / `manual`。
- `total` は処理開始時点の対象フレーム数。途中で増える可能性があるため、
  再走査時に更新する。
- 状態はRedisに置くが、再生判定はNode内のメモリキャッシュを使う。
  Redis更新時にキャッシュも更新する。
- `facemask:PLAYBACK:status` 自体は永続化されるため、再起動時に読み直す。
- terminal（`ready` / `failed`）状態は、起動時と処理完了時にrecordIndexの
  新しい順に `FACE_MASK_STATUS_RETENTION` 件まで残し、それ以外をRedisから
  削除する。処理中の状態は保持する。

### 5.3 状態遷移

```text
recordEmit(index)
  └─ recording
       │ 最後のチャンクから SETTLE_MS
       ▼
     pending
       │ ジョブ開始
       ▼
     processing
       │ 全フレーム処理
       ├─ 成功/顔0件/不正フレーム ──> ready
       ├─ 413/422 ─────────> failed（恒久エラー、即fail-open）
       └─ sidecar停止など ────────> failed（MAX_WAIT_MS後、fail-open）
```

- `recording` は `recordEmit` の時点で立てる。RECORD要求が来たのに
  チャンクが来ない場合も、`RECORD_FALLBACK_MS` 後に `ready`（対象0件）へ。
- `STOP` / `cancelRecordWindow` で途中終了した場合も、存在するフレームを
  `pending` にして処理する。
- 新しいRECORDが始まっても、前のindexの状態は独立して進む。
- `FACE_MASK_MAX_WAIT_MS` は処理ループ中にも確認する。超過時は残りの
  未処理フレームを `failed` にして即fail-openする。

### 5.4 再生経路ごとの扱い

`packages/backend/src/stream/execStream.ts` にブロック判定を入れる。

#### 明示的な `PLAYBACK <index>`

```text
PLAYBACK 42
  → status[42] が recording / pending / processing
  → 再生しない
  → 入力端末へ "PLAYBACK 42: FACE MASK PROCESSING" を返す

PLAYBACK 43
  → status[43] がない（未処理の過去録画）
  → 処理キューに積んで pending にする
  → 再生しない
  → 入力端末へ "PLAYBACK 43: FACE MASK PROCESSING" を返す

PLAYBACK 44
  → status[44] が ready / failed
  → エントリの faceMaskStatus も terminal なら通常どおり再生する
  → 未処理エントリ（処理完了後の遅延チャンク）が残っていれば
     その index を再キューし、再生しない
```

- `currentState.stream.PLAYBACK` を立てない。
- `streamEmit` を送らない。
- `execStream` の戻り値を `boolean` にし、再生した場合だけ `true` を返す。
- `execStreamPreparation` は戻り値を見て `voiceEmit("PLAYBACK")` を抑止する。

#### ランダムPLAYBACK

`PLAYBACK`（indexなし）や `RANDOM PLAYBACK` では、ブロック中の
`recordIndex` のフレームを候補から除外する。

- ランダム選択でブロック中なら再抽選する（上限回数あり）。
- 未処理の過去録画が選ばれた場合は、そのindexだけキューに積み、
  今回は再生しない。次回以降の選択で `ready` になっていれば再生する。
- 全候補がブロック中／未処理なら `NO BUFFER` を返す。
- `streamsRedis.getRandom()` にフィルタ付きの新しいメソッドを追加する。
- recordIndexの状態が `ready` でも、エントリ自身の `faceMaskStatus` が
  terminal でなければ再生しない（遅延チャンク対策）。

#### 連続PLAYBACK

`streams:PLAYBACK:index` のカーソルがブロック中／未処理の位置に来たら、
そのindexをキューに積み、次の再生可能な位置まで進める。
一周しても全部ブロック中／未処理なら再生しない。
候補判定は recordIndex の状態に加えて、エントリの `faceMaskStatus` も見る。

#### timestamp指定・PA

- `findClosestByTimestamp()` の結果がブロック中なら、そのindexをキューに積み、
  連続再生のフォールバックで次の再生可能なエントリを探す。
- `paStreamEmit` も同じフィルタを通す。
- `EMPTY` は対象外。

#### WHOLE

`wholeEmit` は `streamList` からランダムにターゲットを選ぶため、
`PLAYBACK` が選ばれる経路がある。

- `PLAYBACK` を選んだ場合は `faceMaskService.isEntryBlocked()` を通した
  フレームだけを使う。
- 白抜き済みフレームが1件も選べない場合は、`PLAYBACK` を映像として
  送出せず、別のターゲットへ回す。
- 全ターゲットが使えない場合は既存の sinewave フォールバックへ落とす。

#### `faceDetectScenario` との関係

`faceDetectScenario` は `recordEmit` の直後に
`execStreamPreparation("PLAYBACK", ...)` を呼ぶ。
新規録画の `recordIndex` は `recording` なので、この再生では
**新規録画は対象外**になり、既存の再生可能なバッファだけが流れる。

処理が完了して `ready` になれば、次のPLAYBACK周期から新規録画も
再生対象になる。これは今回の要件「処理完了まで再生対象外」に一致する。

### 5.5 復旧

- バックエンド起動時に `facemask:PLAYBACK:status` を読み込む。
  sidecar health確認より先に読み込み、起動直後の再生判定が
  「状態なし」になる時間を最小化する。
- load中に `beginRecording` / `noteChunk` が更新した状態は上書きしない。
- status load完了前は、状態がないindexを再処理キューへ積まない。
  起動直後に別プロセスの録画を処理してしまうのを防ぐ。
- status loadに失敗した場合は、以降はオンデマンド処理を許可する。
  ストリーム初期化に失敗した場合も app.ts の catch から init を試す。
- `recording` は即 `pending` にせず、通常の settle に任せる。
  遅延チャンクが来ればタイマーが延長され、途絶えれば処理される。
- `pending` / `processing` が残っていたら `pending` に戻して再キューする。
- Redisが空でもMongoに未処理データがあれば、バックフィルキューへ入れる。
- 日次Redis FLUSHやプロセス再起動で状態が消えた場合は、
  Redis/Mongoの未処理エントリから状態を再構築する。
- 二重起動を避けるため、録画index単位のRedisロック
  `facemask:PLAYBACK:lock:<index>`（`SET NX PX`）が必要。
  現状は pm2 fork 1プロセス前提で未実装。CLIを同時実行する場合は注意する。

---

## 6. 新規RECORDの自動処理

### 6.1 録画開始

`packages/backend/src/stream/recordEmit.ts` の `recordEmit` で、
`recordIndex` 採番後に状態を `recording` にする。

```text
recordEmit(target?, textPrint?)
  ├─ index = recordIndex
  ├─ faceMaskService.beginRecording("PLAYBACK", index)
  ├─ startRecordWindow("PLAYBACK", index, target)
  ├─ recordReqEmit(...)
  └─ recordIndex++
```

`RECORD AS PLAYBACK` は `recordEmit` 経由なので対象になる。
`RECORD AS <name>` は対象外。

### 6.2 チャンク受信

`workletBufferFromClient` のPLAYBACK分岐で、クライアントの
`faceRotation` を取得して保存する。

```ts
import { clientState } from "../../state";

const faceRotation = clientState.client[id]?.faceRotation ?? 0;

await streamsRedis.push("PLAYBACK", {
  source: "PLAYBACK",
  audio: data.audio,
  video: data.video,
  bufferSize,
  duration: bufferSize / 44100,
  ...(data.index !== undefined ? { recordIndex: data.index } : {}),
  faceRotation,
});
```

- `faceRotation` は `0 | 90 | 270`。
- クライアント側から送られた値は使わず、サーバの `clientState` を正とする。
- push前に `faceMaskService.markChunkIncoming(index)` を呼び、処理済みの
  indexへ遅延チャンクが届いた場合は先に `pending` へ戻す。
  pushから `noteChunk` までの間に未処理JPEGが再生されるのを防ぐ。
- push完了後に `faceMaskService.noteChunk("PLAYBACK", index)` を呼び、
  `lastChunkAt` を更新する。
- 既に `ready` のindexに遅れてチャンクが届いた場合は、
  再度 `pending` にして未処理フレームを処理する（全端末録画の遅延対策）。
- 再生時は recordIndex の状態だけでなく、各エントリの `faceMaskStatus` が
  terminal かどうかも確認する。遅延チャンクは `faceMaskStatus` を持たないため、
  再生されず再処理キューへ回る。

### 6.3 デバウンス

最後のチャンクから `FACE_MASK_SETTLE_MS`（既定3000ms）待って
`pending` にする。

- 対象端末指定のRECORDでも、全端末RECORDでも同じ。
- 全端末RECORDでは端末ごとにチャンクが届くため、
  「最後の1件から3秒」で完了とみなす。
- 3秒では足りない環境では設定で伸ばせる。
- `STOP` や保険タイマーで終了した場合も、最後のチャンクから測る。
- 30チャンク到達時も `recordChunkReceived` が `finishRecording` を呼び、
  settleを予約する。

### 6.4 ジョブ

`FaceMaskJobService` が `pending` のindexを1件ずつ処理する。

```text
1. status = processing
2. streamsRedis.getEntriesByRecordIndex("PLAYBACK", index)
3. 各エントリ:
   a. faceMaskStatus が masked / no_face / failed ならスキップ
   b. video の Data URL を検証
   c. sidecar /v1/mask へ送信
   d. facesDetected > 0 なら
        - masked=true と imageBase64 が揃っていることを確認
        - 返却Base64に data:image/jpeg;base64, を付与
        - Lua CAS で video を LSET
        - faceMaskStatus = masked
      facesDetected === 0 なら
        - video を変更しない
        - faceMaskStatus = no_face
      sidecarエラーなら
        - 413/422 は恒久エラーとして即 failed
        - 5xx・接続エラーは MAX_WAIT_MS まで再試行
        - 顔検出あり/masked=false も no_face にせず failed
4. 全フレーム終了（ループ中に MAX_WAIT_MS を超えたら残りを failed）
5. status = ready / failed（どちらも fail-open で再生可能）
```

- 1フレームの失敗で全体を止めない。失敗フレームは元画像のまま。
- システム的な失敗（sidecar停止、Redis/Mongo接続断）はリトライする。
- `getEntriesByRecordIndex` の失敗も `FACE_MASK_MAX_WAIT_MS` で打ち切り、
  `failed` にして再生を許可する。
- リトライ上限を超えたら `failed` にし、再生を許可する。
- 手動リトライAPI/CLIで `failed` を再処理できる。

### 6.5 失敗時の扱い

ユーザー要件どおり fail-open とする。

- 顔0件: 元の `video` を維持。`faceMaskStatus = "no_face"`。
- 検出エラー: 元の `video` を維持。`faceMaskStatus = "failed"`。
- 顔検出あり/masked=false: 元の `video` を維持。
  `faceMaskStatus = "failed"`、record status = `failed`。
- sidecarの413/422: 即 `failed`（同じ入力の再試行はしない）。
- sidecar停止・5xx・接続エラー: `FACE_MASK_MAX_WAIT_MS`（既定60分）まで
  再試行。超えたら `failed` にして再生を許可する。
- 恒久エラー・MAX_WAIT超過の場合は `status = failed`、それ以外は `ready`。
  どちらもPLAYBACKをブロックし続けない。

匿名化の完全保証はできない。横顔・極小顔・マスク着用などは
見逃す可能性がある。音声は対象外で、声はそのまま残る。

---

## 7. Linux sidecar

### 7.1 構成

```text
services/face-mask/
  Dockerfile
  requirements.txt
  app/
    main.py          # FastAPI / Uvicorn
    masker.py        # MediaPipe + OpenCV
    geometry.py      # face oval / 上部アーチ / 回転
  models/
    face_landmarker.task
```

- Python 3.12をDockerで固定する。
- `mediapipe`、`opencv-python-headless`、`numpy`、`fastapi`、`uvicorn` を
  バージョン固定でインストールする。
- モデルはビルド時にSHA-256を固定して取得するか、リポジトリに同梱する。
- 1プロセス・1ワーカーで起動し、モデルを1回ロードする。
- `OMP_NUM_THREADS=1` などでCPU使用を制限できる。

### 7.2 API

```http
GET /health
```

```json
{
  "ok": true,
  "protocolVersion": 1,
  "model": "mediapipe-face-landmarker",
  "modelVersion": "float16-1",
  "ready": true
}
```

Nodeは起動時または初回ジョブ時に `/health` を確認し、`protocolVersion` が
一致しない場合はsidecarを利用不可としてfail-openする。

```http
POST /v1/mask
Content-Type: application/json
```

```json
{
  "protocolVersion": 1,
  "requestId": "record-42-17",
  "image": {
    "mimeType": "image/jpeg",
    "base64": "..."
  },
  "rotation": 90,
  "options": {
    "upperArchInset": 0.20,
    "expandRatio": 0.02,
    "jpegQuality": 90,
    "detectOnly": false,
    "wireframe": true
  }
}
```

`maxFaces` と最低信頼度はsidecar起動時の環境変数
（`FACE_MASK_MAX_FACES` / `FACE_MASK_MIN_CONFIDENCE`）で固定する。

成功（顔あり）:

```json
{
  "protocolVersion": 1,
  "requestId": "record-42-17",
  "ok": true,
  "facesDetected": 2,
  "masked": true,
  "wireframe": true,
  "image": {
    "mimeType": "image/jpeg",
    "base64": "...",
    "width": 1280,
    "height": 720
  },
  "rotationUsed": 90,
  "processingMs": 45
}
```

成功（顔0件）:

```json
{
  "protocolVersion": 1,
  "requestId": "record-42-17",
  "ok": true,
  "facesDetected": 0,
  "masked": false,
  "rotationUsed": 90,
  "processingMs": 30
}
```

- 顔0件では `image` を返さない。Nodeは元の `video` を維持する。
- エラー時は `ok:false` と `error.code` を返す。
- Base64はData URLプレフィックスを含めない。
- 入力JSONは最大32MiB、画像Base64は最大28MiB、デコード後は16MPを上限とする。
- EXIF Orientationが付いている場合は正規化してから処理する。RECORDの
  canvas JPEGには通常付かない。
- ログにBase64や画像を出さない。

エラーコード案:

| コード | 意味 |
| --- | --- |
| `BAD_JSON` | JSON不正 |
| `INVALID_REQUEST` | 必須項目・型不正 |
| `UNSUPPORTED_PROTOCOL_VERSION` | protocolVersion不一致 |
| `UNSUPPORTED_MIME_TYPE` | JPEG以外 |
| `INPUT_TOO_LARGE` | 入力サイズ超過 |
| `IMAGE_TOO_LARGE` | 画素数超過 |
| `DECODE_FAILED` | JPEGデコード失敗 |
| `MODEL_ERROR` | MediaPipe推論失敗 |
| `ENCODE_FAILED` | JPEGエンコード失敗 |
| `INTERNAL_ERROR` | その他 |

### 7.3 白抜き形状

MediaPipe Face Landmarkerの478ランドマークから顔領域を作る。

1. face oval（顔の輪郭）の下側を顎ラインとして使う。
2. 上側はそのまま使わず、眉ライン付近まで下げた「上部アーチ」にする。
   - `upperArchInset`（既定0.20）で顔の高さに対する下げ量を調整する。
   - 0.12では額を広く覆い、0.20の方が眉上に近いことをスパイクで確認した。
3. 顎ラインと上部アーチを閉じたポリゴンにする。
4. マスクを少し外側へ広げる（顔幅の約2%を目安に `dilate`）。
5. 白 `#FFFFFF` で塗る。
6. 複数顔はすべて処理する（`maxFaces` 既定8）。
7. 出力は元の向き・元の寸法のJPEG品質90。

「上部アーチ」の正確な形状は既存Swiftと一致しない可能性がある。
既存Swiftの出力に近づけるには、0度・90度・270度の実画像で
`upperArchInset` と輪郭の取り方を調整する。

### 7.4 回転

`faceRotation` は「検出用フレームへ適用する時計回りの角度」で、
`0 | 90 | 270` のいずれか。

新規録画:

- `workletBufferFromClient` が `clientState.client[id].faceRotation` を読み、
  PLAYBACKエントリに保存する。
- sidecarは元画像を時計回りに `faceRotation` 回転して検出する。
- マスクを逆回転して元画像に合成する。
- 出力は元の向きのまま。PLAYBACKの見た目は変えない。

過去録画:

- `faceRotation` がないため、各フレームで必ず0度から検出する。
- 顔が取れない場合だけ90度・270度を試す（`rotationSource = "auto"`）。
  前フレームで採用した角度は候補の試行順にだけ使い、0度の試行は省略しない。
  誤検出1回で以降の実顔を見逃すのを防ぐため。
- 顔数だけで向きを選ぶと誤検出することをスパイクで確認したため、
  新しい録画は必ず `faceRotation` を使う。
- 採用した向きを status / `faceMaskRotation` として保存する。
- 手動で回転を上書きするAPIは未実装。MongoバックフィルCLIの
  `--rotation 90` は指定できる。

回転の実装:

- 元画像を回転した画像で検出する。
- 白マスクを回転後座標で作り、逆回転して元画像に戻す。
- 元画像に白マスクを合成してJPEG化する。
- 90/270では幅と高さが入れ替わるため、マスクの回転も同じ寸法で行う。

### 7.5 性能・制約

- スパイク実測: 640×360は平均19.9ms/フレーム（30フレーム合計598.5ms）。
  720pは約20〜37ms/フレーム。
- 本番は640×360を基本、最大720p。フルHD・4Kは対象外。
  720pでも検出時の縮小は必須ではないが、負荷に応じて調整する。
- 1フレームあたりのタイムアウトは既定10秒。
- sidecarは1ワーカーで逐次処理する。Node側の同時実行は既定1。
- リアルタイム音声への影響を避けるため、CPU使用を制限し、
  Mongoバックフィルは夜間などに回す。
- BlazeFace short-rangeのため、遠くの小さな顔は見逃す可能性がある。
  必要ならタイル分割や別検出器を検討する。

### 7.6 ワイヤーフレーム

`FACE_MASK_WIREFRAME_ENABLED=true` のとき、白抜き後に face-api.js 風の
68点ワイヤーフレームを描く。既定は `false`。

- MediaPipe FaceMesh のランドマークを iBUG-68 相当へ写像し、
  face-api.js の `FaceLandmarks68` と同じグループ（顎・眉・鼻・目・口）を描く。
- 線色・点色は face-api.js の既定に合わせる。
  - 線: RGB `(0, 255, 255)`、1px
  - 点: RGB `(255, 0, 255)`、半径2px
- 白抜きできた顔だけに描く。マスク生成に失敗した顔には描かない。クライアントの FACEDETECT 状態には依存しない。
- 眉・顎が隠れないよう、白マスク内側へのクリップは行わない。
- 描画は白抜き後の画像へ行い、最後に元の向きへ戻してJPEG化する。
- 描画に失敗しても白抜き画像は返す（ワイヤーフレームは装飾として扱う）。
- すでに白抜き済みの録画は元画像がないため、ワイヤーフレームを追加できない。
  新規録画と、未処理のMongoバックフィルだけが対象になる。
- sidecarの `/health` は `wireframe: true` を返し、レスポンスにも
  `wireframe` を含める。Node側は要求したのに `false` のとき警告する。

---

## 8. Redis / Mongo 更新

### 8.1 型

`types/streamType.d.ts` の `buffStateType` に任意フィールドを追加する。

```ts
faceRotation?: 0 | 90 | 270;
faceMaskStatus?: "masked" | "no_face" | "failed";
faceMaskedAt?: number;
faceMaskVersion?: number;
```

`streamsRedis.ts` の `serializeStream` / `deserializeStream` にも追加する。
既存データは `undefined` のままで後方互換。

### 8.2 Redisの更新

`streamsRedis` に以下を追加する。

```ts
type RecordEntry = {
  position: number;
  raw: string;
  entry: buffStateType;
};

async getEntriesByRecordIndex(
  name: string,
  recordIndex: number,
): Promise<RecordEntry[]>;

async updateVideoAt(
  name: string,
  position: number,
  expected: { recordIndex?: number; timestamp?: number },
  video: string,
  faceMaskStatus: "masked" | "no_face" | "failed",
): Promise<"updated" | "missing" | "conflict">;
```

`LINDEX` で読んだ位置は、処理中に `LTRIM` が走るとずれる。
`updateVideoAt` はLuaスクリプトで `recordIndex` と `timestamp` を確認してから
`LSET` する。

```lua
local raw = redis.call('LINDEX', KEYS[1], ARGV[1])
if not raw then return 0 end
local obj = cjson.decode(raw)
if tostring(obj.recordIndex) ~= ARGV[2] then return -1 end
if tostring(obj.timestamp) ~= ARGV[3] then return -2 end
obj.video = ARGV[4]
obj.faceMaskStatus = ARGV[5]
obj.faceMaskedAt = tonumber(ARGV[6])
obj.faceMaskVersion = 1
redis.call('LSET', KEYS[1], ARGV[1], cjson.encode(obj))
return 1
```

- `faceMaskStatus` が `masked` / `no_face` / `failed` のエントリは
  再処理しない。
- 位置ずれで `conflict` になった場合は、そのエントリを再取得して
  再試行するか、失敗として記録する。

### 8.3 Mongoの更新

`PLAYBACK` コレクションのドキュメントに以下を追加する。

```js
{
  video: "data:image/jpeg;base64,...",
  faceMasked: true,
  faceMaskStatus: "masked",
  faceMaskedAt: ISODate("..."),
  faceMaskVersion: 1,
  faceMaskRotation: 90
}
```

- `faceMasked` は検索用のboolean。`faceMaskStatus` は詳細。
- `updateOne({ _id: doc._id }, { $set: { ... } })` で更新する。
- `audio` は変更しない。
- `faceMaskStatus` コレクション（または同等の記録）に
  `{ source: "PLAYBACK", recordIndex, status, total, processed, ... }` を保存する。
  `{ source: 1, recordIndex: 1 }` にユニークインデックスを張る。
- `PLAYBACK` に `{ faceMasked: 1, recordIndex: 1, timestamp: 1 }` の
  インデックスを追加する。

### 8.4 退避・復元との関係

`packages/backend/src/mongo/` の以下を更新する。

- `flushStreams.ts` の `rawToDoc`
- `redisToMongo.ts` の `rawToDoc`
- `scripts/mongoToRedis.ts` の `docToRaw`

新フィールドをコピーしないと、退避・復元でマスク状態が失われる。

`flushStreamToMongo` はRedisを読み切って `clear` するため、処理中の
indexを含むとジョブが更新対象を失う。以下のいずれかが必要。

- 処理中のindexがある間は退避しない。
- 退避後にMongo側をジョブで更新する。
- RedisとMongoの両方を処理対象にし、Redis側が消えていればMongoだけ更新する。

`mongoToRedis` は、`faceMaskStatus` が `recording` / `pending` /
`processing` のindexを復元しない、または復元後にPLAYBACKをブロックする。

---

## 9. Mongoバックフィル

過去録画は `scripts/faceMaskBackfill.ts`（案）で処理する。

```bash
# 対象確認
pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --dry-run --limit 100

# 実行
pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --apply
```

オプション:

- `--record-index 42`
- `--since 2026-01-01`
- `--limit 1000`
- `--rotation 90`（自動判定の上書き）
- `--retry-failed`
- `--sleep-ms 0`

処理:

1. `PLAYBACK` から `faceMaskStatus` が `masked` / `no_face` / `failed` 以外の
   ドキュメントを検索する。
   `--retry-failed` 指定時は `failed` も対象にする。
2. 文書単位で `video` をsidecarで処理し、`_id` 単位で `$set` する。
   `recordIndex` 単位のMongo status collectionは未実装で、進捗はログ/CLIで確認する。
3. 413/422 の恒久エラーは `failed` にして次の文書へ進む。
4. 5xx・接続エラーは処理を中断し、未処理のまま終了する。
   再実行時は処理済みドキュメントをスキップして再開する。
5. `recordIndex` がない古いドキュメントも個別に処理する。
   この場合は録画単位の再生ブロックができない。

バックフィルの実行方法:

- 手動CLI（最初の検証・一括処理）
- バックエンド起動時の低優先度バックフィル
  （`FACE_MASK_BACKFILL_ENABLED=true`、`FACE_MASK_BACKFILL_BATCH` 件ずつ）
- 定期実行（cron / systemd timer）

起動時バックフィルはsidecarのhealth確認が成功したときだけ開始する。
新規RECORDのキューがある間はバッチの途中でも停止し、キューを優先する。
sidecarの一時障害時は未処理ドキュメントを変更せず、次回起動時に再試行する。
恒久エラーのドキュメントだけ `failed` として次へ進む。
CLIも `FACE_MASK_UPPER_ARCH_INSET` / `FACE_MASK_JPEG_QUALITY` をsidecarへ渡す。
まず `--dry-run` で実際の件数と `video` サイズを測る。

### 9.1 想定規模

- 30件/録画 × 25回/日 = **750件/日**。
- Mongoの保存期間は **2週間分**。合計は約 **10,500件**。
- 解像度は全件640×360 JPEG。最大720p。フルHDは仕様誤り。
- 全件の `video` Data URL長（`data:image/jpeg;base64,` 23文字込み）:
  - 最小 31,571 / 25% 63,723 / 中央値 68,583 / 75% 72,235 / 最大 83,231 / 平均 66,775
- 平均66,775文字で計算すると、video文字列は約701MB/2週間:
  - 750件/日 × 66,775 ≒ 50MB/日
  - 10,500件 × 66,775 ≒ 701MB/14日
- 音声は1件あたり約32KB（8192 frames、Float32）。10,500件で約344MB。
- video + audio で約1.0GB/2週間。Mongo/BSON/インデックスの
  オーバーヘッドを含めると約1.1〜1.3GB程度と見込む。
- 720pが混ざる場合、videoはおおよそ2〜3倍になる可能性がある。
  2週間でvideo 1.4〜2.1GB、音声込みで1.7〜2.5GB程度（概算）。
- Mongoの1ドキュメント上限16MBに対して、1フレームは十分小さい。
- バックフィル処理量: 2週間分の10,500件。1件20〜100msなら
  3.5〜17.5分。1件200msでも35分。夜間の分割実行で十分収まる見込み。
- `PLAYBACK_MAX_CHUNKS=3000` は約100セッション分。
  25回/日なら約4日でRedisから消えるため、Redisは直近4日、
  Mongoは2週間の保存になる。
- 夜間に分割実行する方針で問題ない見込み。実際の処理時間で再評価する。

### 9.2 未処理の過去録画の再生

**採用: 再生対象になった時点でキューに積み、その録画だけブロックする。**

- 明示的な `PLAYBACK <index>` で未処理のindexが指定されたら、
  `pending` にして処理キューへ積み、その回は再生しない。
- ランダム／連続PLAYBACKで未処理のindexが選ばれた場合も、
  そのindexだけキューに積み、今回は再生しない。
- `ready` / `failed` になった録画だけ再生する。
- 夜間バックフィルは、まだ再生対象になっていない過去録画を
  先回りして処理するために使う。
- 未処理の過去録画を起動時に一括でブロックしないため、
  大量の過去データがあっても全再生が止まらない。

---

## 10. API / CLI / 運用

### 10.1 状態確認API（実装済み）

```http
GET /api/face-mask/health
GET /api/face-mask/records
GET /api/face-mask/records/:recordIndex
POST /api/face-mask/records/:recordIndex/retry
Authorization: Bearer <token>
```

`FACE_MASK_API_TOKEN` を設定し、Bearer認証を必須にする。未設定時は503。
状態確認APIは画像を返さない。

レスポンス例:

```json
{
  "ok": true,
  "records": [
    {
      "recordIndex": 42,
      "status": "processing",
      "total": 30,
      "processed": 12,
      "masked": 10,
      "noFace": 2,
      "failedCount": 0
    }
  ]
}
```

- 画像は返さない。
- `POST /retry` は `failed` / `ready` のindexを再処理する。
- 既存の `POST /api/face-mask` は `chats` 最新1枚用として残す。
  Linuxで使う場合はsidecarへ移行するかは別途判断する。
- CORS除外は `/api/face-mask` と `/api/face-mask/` 配下を対象に変更済み。

### 10.2 CLI

```bash
# 状態一覧
pnpm -F backend exec tsx scripts/faceMaskStatus.ts --list

# sidecar health
pnpm -F backend exec tsx scripts/faceMaskStatus.ts --health

# 手動リトライ
pnpm -F backend exec tsx scripts/faceMaskStatus.ts --retry 42

# Mongoバックフィル
pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --dry-run --limit 100
pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --apply --limit 1000
```

### 10.3 sidecarの運用

Docker Composeで `face-mask` サービスを追加する（確定）。

```yaml
face-mask:
  build: ../services/face-mask
  container_name: face-mask
  restart: unless-stopped
  ports:
    - "127.0.0.1:8091:8091"
  environment:
    - FACE_MASK_MODEL=/models/face_landmarker.task
    - OMP_NUM_THREADS=1
```

- ホストのNodeから `127.0.0.1:8091` で接続する。
- コンテナを公開ネットワークに出さない。
- `/health` を監視し、失敗時はNode側でリトライ・fail-open。
- モデルファイルはビルド時に固定。実行時にダウンロードしない。

---

## 11. 設定

実装済み:

| 変数 | 既定 | 内容 |
| --- | --- | --- |
| `FACE_MASK_ENABLED` | `false` | 機能全体の有効化 |
| `FACE_MASK_SIDECAR_URL` | `http://127.0.0.1:8091` | sidecarのURL |
| `FACE_MASK_SIDECAR_TOKEN` | 未設定 | 任意の共有トークン（backendとsidecarの両方） |
| `FACE_MASK_API_TOKEN` | 未設定 | 状態確認APIのBearerトークン。未設定ならAPI無効 |
| `FACE_MASK_TIMEOUT_MS` | `10000` | 1画像のタイムアウト |
| `FACE_MASK_SETTLE_MS` | `3000` | 録画終了後のデバウンス |
| `FACE_MASK_MAX_WAIT_MS` | `3600000` | sidecar停止時のfail-openまでの時間（60分） |
| `FACE_MASK_RETRY_DELAY_MS` | `30000` | sidecar失敗時の再試行間隔 |
| `FACE_MASK_MAX_FACES` | `8` | 1画像あたりの最大顔数（sidecar環境変数） |
| `FACE_MASK_MIN_CONFIDENCE` | `0.5` | 顔検出の最低信頼度（sidecar環境変数） |
| `FACE_MASK_JPEG_QUALITY` | `90` | 出力JPEG品質（1〜100にclamp） |
| `FACE_MASK_UPPER_ARCH_INSET` | `0.20` | 上部アーチの下げ量（0〜0.45にclamp） |
| `FACE_MASK_WIREFRAME_ENABLED` | `false` | 白抜き後のface-api.js風68点ワイヤーフレーム |
| `FACE_MASK_ROTATION_AUTO` | `true` | 過去データの回転自動判定 |
| `FACE_MASK_BACKFILL_ENABLED` | `false` | 起動時バックフィル |
| `FACE_MASK_BACKFILL_BATCH` | `100` | バックフィルのバッチ件数 |
| `FACE_MASK_STATUS_RETENTION` | `200` | Redisに残すterminal状態数 |

既存の `REMOVE_FACE_*` はmacOSのSwift版用として残す。
LinuxのRECORD白抜きは `FACE_MASK_*` を使う。
`FACE_MASK_MAX_FACES` / `FACE_MASK_MIN_CONFIDENCE` / `FACE_MASK_SIDECAR_TOKEN` は
sidecarコンテナ側にも設定する（Docker Composeは `docker/.env` を読む）。

---

## 12. テスト

### 12.1 Node

- `recordEmit` が `recording` を立てる。
- 30チャンク後のデバウンスで `pending` → `processing` → `ready`。
- 全端末RECORDで最後のチャンクからデバウンスされる。
- `STOP` / 保険タイマーで途中終了しても部分処理される。
- `PLAYBACK <index>` が `recording` / `pending` / `processing` で再生されない。
- ランダムPLAYBACK・連続PLAYBACK・timestamp再生・PAで
  ブロック中indexが除外される。
- `execStreamPreparation` がブロック時に読み上げない。
- 顔0件・sidecarエラーで `video` が変更されない。
- Redis CASが位置ずれを検出する。
- Mongoの `$set` が `_id` 単位で行われる。
- `flushStreams` / `redisToMongo` / `mongoToRedis` が新フィールドを保持する。
- 再起動復旧。
- Base64をログに出さない。

### 12.2 sidecar

- 顔1件・複数件・0件。
- 0度・90度・270度。
- 横顔、マスク、極小顔。
- JPEG以外、壊れたJPEG、画素数超過。
- 出力の向き・寸法が入力と一致する。
- 白マスクが顔領域に掛かり、顔0件では画像を変更しない。
- `wireframe: true` で白抜き後の全顔に68点が描かれ、`false` では描かれない。
- `wireframe: true` でも眉・顎が白マスク外へはみ出して表示される。
- 処理時間の計測。

### 12.3 提供サンプルの確認結果

`sample/` の画像を確認した（2026-12-12時点）。

- 13枚のPNG。すべて 2880×1864、RGBA、約3.9〜5.0MB。
- いずれもブラウザのスクリーンショットで、macOSのメニューバー、ChromeのUI、
  アプリの映像が含まれる。`15.28.16` 系にはface-api.jsのランドマーク線も
  描画されている。
- そのため、RECORDの生JPEG（`video` Data URL）ではなく、白抜き入力には使えない。
- 目視では0度・90度・270度相当の向きが含まれる。
  - 0度: `2026-12-12 15.27.13.png` など
  - 90度補正: `2026-12-12 15.28.16.png` など
  - 270度補正: `2026-12-12 15.26.29.png` など
- すべて1顔。0顔、複数顔のサンプルはない。
- 本番のRECORDは `toBase64()` のJPEG Data URL。提供サンプルはPNGで、
  実JPEGのサイズ・画質・処理時間の評価には使えない。
- 本番は640×360、最大720p（フルHDは仕様誤り）。サンプルは2880×1864の
  スクリーンショットなので、解像度・画質の参考にはならない。
- `sample/` は個人情報を含むため、リポジトリにコミットしない。
  `.gitignore` に追加済み。

### Redis現行データ

`streams:PLAYBACK:buff` を読み取り確認した（2026-12-12時点）。

- 374エントリ、21個の `recordIndex` グループ。
- すべて640×360のJPEG Data URL。Base64長は約60〜71KB。
- `faceRotation` は未保存（現行コードにはまだない）。
- 0度・90度・270度相当の向きが混在している。
- 一部のグループは30件未満（LTRIMや録画途中）。
- 天井付近に小さく顔が写るフレームはあるが、確実な顔0件・複数顔の
  サンプルとしては不十分。
- 現行データは実際のRECORD JPEGなので、**コピーして**スパイク入力に使える。
  上書きジョブを本番Redisに直接実行しない。
- RedisからMongoへ退避する経路では、Mongo側も同じ解像度になる。
- Mongo側も全件640×360、平均66,775文字（Data URL込み）と確認済み。
  720pのデータが混ざる場合は、別途サイズを確認する。

### sidecarスパイク結果

`services/face-mask/` のDockerイメージをビルドし、現行Redisのコピーで確認した。

- 30フレーム（recordIndex 8、640×360）: 平均19.9ms/フレーム、合計598.5ms
- 720p: 約20〜37ms/フレーム
- 出力は元の向き・元の寸法を維持
- 顔0件: `facesDetected:0`, `masked:false`。画像は返らない
- 2顔の合成画像: 両方に白マスクが掛かった
- `FACE_MASK_MIN_CONFIDENCE=0.5` で30フレームすべて1顔検出
- `0.35` では1フレームで2顔検出（誤検出）
- 2顔の合成画像は3顔検出（1件は重複または誤検出）。白マスクは2顔に掛かった。
  重複除去は今後の課題。
- `upperArchInset=0.12` は額を広く覆う。0.20の方が眉上に近い
- 顔数だけによる回転自動判定は誤検出するため、新規録画は
  `faceRotation` を必須にする方針を確認

追加で必要なサンプル:

- 現行Redisからコピーできるため、640×360の実JPEGは追加不要。
- 顔0件のフレーム。
- 2顔以上のフレーム。
- 720p時のフレーム（最大解像度の確認用）。
- 90度・270度のラベルはこちらで目視分類するが、分かれば指定してほしい。

### 12.4 結合

- 実際のRECORD 30チャンクをRedisに保存し、自動処理後に
  `PLAYBACK <index>` で白抜き済みフレームが流れる。
- `faceDetectScenario` の録画直後PLAYBACKで、新規indexが除外され、
  処理後に再生対象になる。
- Mongoの過去録画をバックフィルし、白抜き済みのまま保持される。

---

## 13. リスクと未決事項

### リスク

- **sidecarの運用追加**: Python 3.12、MediaPipe、OpenCV、モデルの管理が増える。
- **sidecar停止時のブロック**: fail-openまで最大60分、新規録画が再生できない。
  この待ち時間が運用上許容できるか確認する。
- **CPU負荷**: 白抜き処理がリアルタイム音声・WebRTCに影響する可能性。
  `OMP_NUM_THREADS=1`、nice、バックフィルの時間帯制限を検討。
- **sidecarイメージサイズ**: MediaPipe/OpenCV/Matplotlibで約1.1GB。
  本番ではマルチステージビルドや依存削減を検討する。
- **検出精度**: 横顔・極小顔・マスク着用で見逃す。fail-openのため
  匿名化の完全保証はできない。
- **過去データの回転**: `faceRotation` がないため自動判定が必要。
  誤判定時は手動指定。
- **Mongoの処理量**: 2週間分・約10,500件、640×360。1件20〜100msなら
  3.5〜17.5分で処理できる見込みだが、MediaPipeの実処理時間は未確認。
- **再生ブロックの漏れ**: ランダム・連続・timestamp・PAの
  全経路でフィルタが必要。
- **上書きの不可逆性**: 原本は残らない。誤検出時も戻せない。
- **退避との競合**: `flushStreamToMongo` が処理中にRedisを消す可能性。
- **全端末録画の回転混在**: 過去データは端末IDを持たないため、端末ごとに
  回転が違う録画では自動判定が誤る可能性がある。新規データはチャンク単位の
  `faceRotation` で回避する。
- **`recordIndex` の再利用**: 再起動・LTRIMでindexが再利用されると
  状態が衝突する既存リスク。将来はセッションUUIDを追加したい。
- **音声**: 画像のみ対象。声はそのまま残る。
- **見た目の再現**: 既存Swiftの上部アーチと完全一致させるには
  実画像での比較調整が必要。

### 確定済み

- sidecarはDocker ComposeのPython 3.12コンテナ。
- 過去録画は再生対象になった時点でキューに積み、その録画だけブロック。
- sidecar停止・タイムアウト時は60分でfail-open。
- 1フレーム内のすべての顔を白抜きする（最大8顔）。
- `RECORD AS <name>` は対象外。
- 上部アーチはface oval上側を眉上まで下げる案で進める。

### 未決事項

1. Mongoの音声・インデックス込みの実容量（videoは確認済み）。
2. 上部アーチの最終調整値。実画像での比較が必要。
3. 既存 `POST /api/face-mask` をsidecarへ移行するか。
4. 全端末録画で端末ごとに回転が違う過去データの扱い。

---

## 14. 実装フェーズ

### Phase 1: sidecarスパイク（完了）

- Python 3.12 + MediaPipeのDockerイメージ。
- 現行Redisの640×360 JPEGをコピーして、0度・90度・270度の
  機能確認を行う。本番Redisは上書きしない。
- 720pデータがあれば処理時間を追加確認する。
- 0顔・複数顔のサンプルが揃い次第、白抜きと処理時間を確認。
- 上部アーチの調整値を決める。

### Phase 2: 状態管理と再生ブロック（完了）

- `buffStateType` / `streamsRedis` の拡張。
- `faceMask` 状態管理、ジョブキュー、復旧。
- `execStream` / `execStreamPreparation` のブロック。
- テスト。

### Phase 3: 新規RECORDの自動処理（完了）

- `recordEmit` / `workletBufferFromClient` のフック。
- `faceRotation` の保存。
- Redis LSET（CAS）。
- 失敗時のfail-open。

### Phase 4: Mongoバックフィル（CLI完了）

- `faceMaskStatus` コレクション、インデックス。
- バックフィルCLI/サービス。
- `flushStreams` / `redisToMongo` / `mongoToRedis` のフィールド対応。

### Phase 5: 運用（CLI/health完了）

- 状態確認CLI。
- sidecar health監視。
- パフォーマンス・CPU調整。
- ドキュメント更新。

---

## 15. 参考ファイル

- `packages/backend/src/stream/recordEmit.ts`
- `packages/backend/src/stream/audioWorklet/workletBufferFromClient.ts`
- `packages/backend/src/stream/execStream.ts`
- `packages/backend/src/cmd/execStreamPreparation.ts`
- `packages/backend/src/cmd/splitSpace/splitPlaybackWithIndex.ts`
- `packages/backend/src/redis/streamsRedis.ts`
- `packages/backend/src/mongo/flushStreams.ts`
- `packages/backend/src/mongo/redisToMongo.ts`
- `packages/backend/scripts/mongoToRedis.ts`
- `packages/backend/scripts/faceMaskBackfill.ts`
- `packages/backend/scripts/faceMaskStatus.ts`
- `packages/backend/src/faceMask/`
- `packages/backend/src/removeFaceImage/service.ts`
- `types/streamType.d.ts`
- `document/recordEmit.md`
- `document/redis.md`
- `document/removeFaceImageMode.md`
