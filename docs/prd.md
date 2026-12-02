# 居宅療養管理指導 自動要約 Chrome拡張 仕様書

作成日: 2026-07-09
対象システム: モバカル(https://s2.movacal.net/)
引き継ぎ先: Claude Code

---

## 1. 目的

モバカルのカルテ記載画面で、居宅療養管理指導のテキストボックスにフォーカスした状態でキーボードショートカットを押すと、カルテ本文を読み取り、AIが適切なプリセットを選択・患者状態に合わせて調整した要約文を居宅療養管理指導欄に自動記載する。

## 2. 全体構成

```
Chrome拡張 (content script + service worker)
    │  カルテ本文テキストのみ送信
    ▼
Vercel 中継API (東京リージョン hnd1)
    │  環境変数のAPIキーを付与して転送
    ▼
Amazon Bedrock Nova 2 Lite(jp.、東京・大阪。2026-12-02〜本番) ※ Azure OpenAI 東日本は切り戻し用に 2〜4 週間残す。bedrock-migration-research.md 参照
```

- 患者への明示的同意は取得済み(APPI対応済み、運用側で担保)
- Azure側のabuse monitoring(プロンプト30日保持)のオプトアウト申請を推奨(未確認・要対応)

## 3. 調査で確定した事実(2026-07-09 実機確認済み)

### 3.1 フレーム構造

- カルテ記載画面は **iframe内** にある(動的生成のため親documentのquerySelectorAllでは検出されない)
- 対象フレーム: DevToolsのフレームセレクタ上で **p1(25.1)** と表示されるフレーム
- ドメインは親と同じ **s2.movacal.net 配下**(クロスオリジンではない)
- → manifest の content_scripts に **`"all_frames": true`** が必須

### 3.2 対象要素(すべて対象フレーム内、idは患者をまたいで固定であることを確認済み)

| 役割 | 要素 | 備考 |
|---|---|---|
| カルテ本文(読み取り元) | `textarea#objective` | プレーンテキスト実データ。改行は `\n` |
| カルテ本文HTML版 | `textarea#objective_tkRichTextFormatted` | `<div>`入りHTML。**使用しない** |
| 居宅療養管理指導(書き込み先) | `textarea#homeguiding` | `_tkRichTextFormatted`の裏要素なし |
| ご家族連絡事項 | `textarea#message2family` | 今回スコープ外(将来拡張候補) |

### 3.3 リッチテキストの二層構造

- カルテ本文欄は「画面表示層(リッチテキストエディタ) + 裏のtextarea 2本」の構造
- 画面上の編集内容は裏のtextareaに同期される
- **読み取りは `#objective` のvalueをそのまま使えばよい**(表示層のDOM解析は不要)

### 3.4 書き込み方式(実機で表示反映を確認済み)

`textarea.value = x` の直接代入ではフレームワークが変更検知しない可能性があるため、ネイティブsetterを使用する:

```javascript
const ta = document.getElementById('homeguiding');
const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
setter.call(ta, summaryText);
ta.dispatchEvent(new Event('input', { bubbles: true }));
ta.dispatchEvent(new Event('change', { bubbles: true }));
```

この方式で画面表示への反映を確認済み。

### 3.5 参考: 対象フレーム内のtextarea一覧(実機列挙結果)

```
0  change_important_memo   (重要メモ)
1  act
2  patient_summary
3  patient_summary_hidden
4  pres_note               (処方メモ)
5  pres_note_inner
6  karte_memo
7  injection
8  objective               ← 読み取り元
9  objective_tkRichTextFormatted
10 homeguiding             ← 書き込み先
11 message2family
```

## 4. Chrome拡張 仕様

### 4.1 manifest.json (Manifest V3)

- `manifest_version`: 3
- `content_scripts`:
  - `matches`: `["https://s2.movacal.net/*"]`
  - `all_frames`: true
- `commands`: ショートカット定義(`Ctrl+Shift+Y` で確定。Macは `Command+Shift+Y`)
- `key`: 拡張IDを全端末で固定するため必須(開発者モード配布のため。CORS許可オリジンの前提)
- `permissions`: `["storage"]`(必要に応じて)
- `host_permissions`: 中継APIのURL
- Azure APIキーは拡張内に**一切置かない**(共有シークレットトークンは同梱する。§5.3参照)

### 4.2 動作フロー

1. ユーザーが居宅療養管理指導欄(`#homeguiding`)にフォーカスした状態でショートカットを押す
2. service workerが `chrome.commands.onCommand` で受信し、アクティブタブの全フレームにメッセージ送信
3. content script(各フレームで動作)は自フレーム内で以下を判定:
   - `document.activeElement?.id === 'homeguiding'` → 処理続行
   - 該当しないフレームは無視(これにより正しいフレームだけが反応する)
4. `document.getElementById('objective').value` を取得
5. 空チェック(カルテ本文が空なら中断し、その旨を通知)
6. 中継API(Vercel)へPOST
7. レスポンスの要約文を3.4の方式で `#homeguiding` に書き込み
8. 処理中の表示は**マウスカーソルをスピナーにする**(`cursor: progress` を対象フレームのbody/textareaに適用)控えめなものとする(2026-07-09確定)。成功は要約文が欄に入ることで自明。**失敗時のみ**小さなエラー通知を表示する

### 4.3 activeElement判定に関する注意(未確認事項)

- ショートカット押下時、フォーカスが`homeguiding`にあることを前提としている
- **DevToolsを開いた状態や拡張ポップアップ経由ではフォーカスが外れるため、必ずcommands(ショートカット)経由で起動すること**
- 実装後、実機で `activeElement` が期待通り取れるかの動作確認が必要(調査ステップとしては未実施)
- フォールバック案: activeElementが取れない場合でも、フレーム内に `#homeguiding` と `#objective` が両方存在すれば処理対象とみなす、という緩和判定も選択肢(誤爆リスクとのトレードオフ。初期実装はactiveElement厳格判定を推奨)

### 4.4 エラーハンドリング

- カルテ本文が空 → 「カルテ本文が空です」通知して中断
- カルテ本文が上限(目安: 2万字)超過 → エラー通知して中断(通常運用では発生しない想定の安全弁)
- 中継APIエラー / タイムアウト(30秒) → エラー通知、`homeguiding`は変更しない
- `homeguiding`に既存テキストがある場合 → **確認ダイアログ(confirm)を出してから上書き**。キャンセル時は何もしない(2026-07-09確定)

## 5. 中継API(Vercel)仕様

### 5.1 構成

- Vercel Functions、**リージョン: hnd1(東京)を明示指定**
- エンドポイント: `POST /api/summarize`
- 環境変数: `AZURE_ENDPOINT`, `AZURE_API_KEY`, `AZURE_DEPLOYMENT`(Azure)／`LLM_PROVIDER`, `AWS_ROLE_ARN`, `BEDROCK_MODEL_ID`(Bedrock。2026-12-02 追加、setup.md §7)
- APIキーはVercelの環境変数にのみ存在

### 5.2 リクエスト/レスポンス

```
POST /api/summarize
Request:  { "karte": "カルテ本文全文" }
Response: { "summary": "居宅療養管理指導用の要約文", "preset": "選択されたプリセット名" }
Error:    { "error": "メッセージ" } + 適切なHTTPステータス
```

### 5.3 セキュリティ

- CORS: 拡張のオリジン(`chrome-extension://<拡張ID>`)のみ許可(manifestの`key`でID固定が前提)
- 簡易認証: 共有シークレットヘッダ(`X-Extension-Token`)。トークンは**拡張フォルダに同梱**して配布(2026-07-09確定。医師側の設定作業なし)
  - 注: 拡張コードは端末上で読めるため完全な秘匿は不可。目的はエンドポイントの野良利用防止
  - トークンが漏れてもAzure APIキーは漏れない(キーはVercel環境変数のみ)。被害は要約エンドポイントの不正利用によるAzure利用料増に限定
  - ローテーション: Vercel環境変数を変更 → 新トークン入りの拡張フォルダを再配布
- レートリミット: 簡易レートリミットを実装(不正利用時のコスト被害を抑制)
- ログにカルテ本文を**残さない**(console.log禁止、Vercelのログ設定確認)

## 6. AI処理仕様

### 6.1 モデル

- **本番(2026-12-02〜)**: Amazon Bedrock `jp.amazon.nova-2-lite-v1:0`(東京・大阪)。zaimaru 本番 AWS アカウントの kyotaku 専用 IAM ロールを Vercel OIDC で引き受ける(`LLM_PROVIDER=bedrock`)
- 切り戻し用(停止予定): Azure OpenAI `movacal-kyotaku-ai`(RG `movacal_kyotaku_ai`、**東日本リージョン**)
- デプロイメント: `gpt-4.1-mini`(gpt-4.1-mini 2025-04-14, GlobalStandard)
- 経緯: 初期構築時(2026-07-09)はスウェーデン中部の `hyos-mfrzvno2-swedencentral`(デプロイ `gpt-4.1-mini-2`)を使用していたが、2026-08-25に別プロジェクトのリソース整理で削除・purgeされたため、2026-08-26に東日本リソースへ移行

### 6.2 プロンプト設計(2026-07-09 実装済み)

- プリセット12種は [presets.md](presets.md) 参照(受領・整理済み)
- 方式: **AIはプリセットの番号のみを選び、文章はサーバー側で定型文から組み立てる**
  - 出力が定型文と一字一句一致することをコードで保証(AIの創作余地ゼロ)
  - AIの出力形式: JSON mode で `{ preset_ids: number[], reason: string }`
  - 選択数: 明確に複数該当なら2つ、そうでなければ1つ(最大2つ。超過分はサーバーで切り捨て)
  - 該当なし(空配列)・全候補がガードで除外された場合は、サーバー側で既定の #2「水分補給をこまめに行なってください」を記載(2026-08-26確定。応答に `fallback: true` を付与)
  - 2つの場合は改行区切りで居宅療養管理指導欄に記載
- カルテのSOAP構造(S/O/A/P、#付き病名リスト)を前提としつつ自由形式も許容

### 6.3 制約・ガード

- 選択はカルテに書かれている事実のみに基づく(推測・創作の禁止を明示)
- 「緊急時は救急要請をしてください」はプリセットから除外(使用しない)
- 寝たきり患者に「転倒に注意してください」を選ばない(プロンプトで禁止)
- 「人工呼吸器の取り扱いに注意してください」はNPPV/IPPV/BiPAPの明記時のみ
  - **二重ガード**: プロンプトで禁止 + サーバー側でもカルテ本文に該当文字列がなければコードで除外
- 2026-12-02 追加: 水分制限・飲水制限の記載があれば #2 を選ばない(プロンプト＋コード)。#5(寝たきり)・#7・#8・#10 にもキーワードの二重ガードを追加。一覧は [presets.md](presets.md)「キーワードによる二重ガード」

## 7. 確定事項(2026-07-09 質疑で決定)

| # | 項目 | 決定内容 |
|---|---|---|
| 1 | 配布方法 | **開発者モードで手動読み込み**。manifest.jsonに`key`フィールドを入れて拡張IDを全端末で固定(CORS設定の前提) |
| 2 | 利用者 | **同一クリニックの医師数名**。セットアップ手順書を成果物に含める |
| 3 | 既存テキストがある場合 | **確認ダイアログ(confirm)を出してから上書き**。キャンセル時は何もしない |
| 4 | プリセット一覧 | **受領・整理完了(2026-07-09)**。12種+適用条件+禁止ルールを [presets.md](presets.md) に確定。出力は該当1〜2個を改行区切り・一字一句そのまま |
| 5 | Azure OpenAI | **スウェーデン中部リージョンにデプロイ済み**(デプロイメント: `gpt-4.1-mini-2`)。APPI上問題ないことを確認済み(2026-07-09)。キーは環境変数のみで扱う |
| 6 | Vercelプラン | **Pro**。30秒タイムアウト設計で問題なし |
| 7 | カルテ本文の長さ | **1回の診察記録のみで短い**運用。安全弁として上限超過時(目安: 2万字)はエラーで中断 |
| 8 | ショートカットキー | **Ctrl+Shift+Y で確定**(Windows中心。Macは Command+Shift+Y を併記定義) |
| 9 | プリセット名の表示 | **ユーザーには表示しない**。APIレスポンスの`preset`はデバッグ用途のみ |
| 10 | 認証トークンの設定 | **拡張フォルダに同梱**(設定作業不要)。漏洩時はVercel環境変数を変更しフォルダ再配布でローテーション。トークンが漏れてもAzureキーは漏れない(キーはVercel環境変数のみに存在) |
| 11 | 中継APIのレートリミット | **簡易レートリミットを実装**(トークン漏洩時のコスト被害を抑制) |
| 12 | SOAP前提 | ほぼ常にSOAP形式。**形式が崩れていても読める範囲で要約する**(プロンプトは「SOAPを想定しつつ自由形式も許容」) |
| 13 | テスト方法 | **テスト用患者をモバカル上に用意できる**。実機テストはテスト患者で実施 |

### 7.1 残TODO

| # | 項目 | 状態 |
|---|---|---|
| 1 | ~~プリセットの整理~~ | **完了(2026-07-09)** → [presets.md](presets.md) |
| 2 | activeElement判定の実機確認 | 未(4.3参照)。setup.md §4のテスト手順で実施 |
| 3 | ~~Azureデプロイメント名・エンドポイント・キーの受領~~ | **完了(2026-07-09)**。スウェーデン中部 / `gpt-4.1-mini-2`。キーは.env.local→Vercel環境変数 |
| 4 | Azure abuse monitoringオプトアウト申請 | 状態未確認 |
| 5 | 複数患者ウィンドウ同時表示時の挙動確認 | 未(activeElement判定なら原理上安全) |
| 6 | Vercelデプロイ + 環境変数設定 | 未(Vercelログイン待ち)。手順はsetup.md §1 |

## 8. 将来拡張(スコープ外メモ)

- `#message2family`(ご家族連絡事項)への同様の自動記載
- プリセットの管理UI(現状はプロンプト埋め込みで開始)