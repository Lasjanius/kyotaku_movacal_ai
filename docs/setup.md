# セットアップ手順書

居宅療養管理指導 自動要約 Chrome拡張の導入手順。
管理者(ひびき)向けの手順と、各医師の端末への配布手順に分かれています。

- 拡張ID(全端末で固定): `klnbkadiabgabkbhfpdagfmohgkcihkk`
- 対応ショートカット: Windows `Ctrl+Shift+Y` / Mac `Command+Shift+Y`

---

## 1. 中継APIのデプロイ(管理者・初回のみ)

### 1.1 共有トークンの生成

ターミナルで一度だけ実行し、出力された文字列を控える:

```bash
openssl rand -hex 32
```

### 1.2 Vercelへデプロイ

1. このリポジトリをVercel(Proアカウント)にインポート(GitHub連携が楽)
2. プロジェクトの Settings → Environment Variables に以下を設定:

| 変数名 | 値 | 備考 |
|---|---|---|
| `EXTENSION_TOKEN` | 1.1で生成したトークン | 拡張側config.jsと同じ値にする |
| `ALLOWED_ORIGIN` | `chrome-extension://klnbkadiabgabkbhfpdagfmohgkcihkk` | 拡張IDは固定 |
| `STUB_MODE` | `1` | **最初はスタブモードで動作確認する** |
| `AZURE_ENDPOINT` | `https://movacal-kyotaku-ai.openai.azure.com`(Azure OpenAI `movacal-kyotaku-ai`、RG `movacal_kyotaku_ai`、東日本) | .env.local参照。AI Foundry形式 `https://<名前>.cognitiveservices.azure.com` でも可 |
| `AZURE_API_KEY` | AzureのAPIキー | .env.local参照 |
| `AZURE_DEPLOYMENT` | デプロイメント名(現在: `gpt-4.1-mini`) | .env.local参照 |
| `AZURE_API_VERSION` | 例: `2025-01-01-preview` | 省略時もこの値がデフォルト |
| `LLM_PROVIDER` | `azure` または `bedrock` | 省略時は `azure`。切り替えは §7 |
| `AWS_ROLE_ARN` | kyotaku 用 IAM ロールの ARN | `bedrock` のとき必須。zaimaru の terraform の output で確認する。実値は文書に書かない |
| `AWS_REGION` | `ap-northeast-1` | 省略時もこの値 |
| `BEDROCK_MODEL_ID` | `jp.amazon.nova-2-lite-v1:0` | 省略時もこの値。国内(東京・大阪)だけで推論するプロファイル |

3. デプロイ後、発行されたURL(例: `https://xxxx.vercel.app`)を控える
4. 動作確認(トークンを入れて実行。`STUB_MODE=1`ならAzure未設定でも通る):

```bash
curl -s -X POST https://xxxx.vercel.app/api/summarize \
  -H "Content-Type: application/json" \
  -H "X-Extension-Token: <1.1のトークン>" \
  -d '{"karte": "S: 咳嗽あり\nO: SpO2 96%"}'
# → {"preset":"stub","summary":"【テスト出力】..."} が返ればOK
```

### 1.3 Vercelのログ設定確認

カルテ本文がログに残らないことを確認する(PRD §5.3)。コード側では本文をログ出力していないが、Vercelの Observability 設定でリクエストボディのキャプチャ系機能が無効であることを確認する。

## 2. 拡張の設定(管理者)

`extension/config.js` の2箇所を書き換える:

```javascript
API_BASE_URL: 'https://xxxx.vercel.app',   // 1.2のURL(末尾スラッシュなし)
EXTENSION_TOKEN: '<1.1のトークン>',
```

書き換えた `extension/` フォルダ一式が配布物になる(zipで各医師に渡す、共有フォルダに置く等)。

## 3. 各医師の端末へのインストール

1. `extension` フォルダを端末の消えない場所に置く(例: `C:\tools\kyotaku-ext`。**デスクトップ等で後から移動・削除しないこと**)
2. Chromeで `chrome://extensions` を開く
3. 右上の「デベロッパーモード」をON
4. 「パッケージ化されていない拡張機能を読み込む」→ 1のフォルダを選択
5. 表示された拡張のIDが `klnbkadiabgabkbhfpdagfmohgkcihkk` であることを確認
6. **すでに開いていたモバカルのタブをリロードする**(重要)
7. ショートカットが割り当たっているか確認: `chrome://extensions/shortcuts` で「カルテ本文から居宅療養管理指導を自動生成」に `Ctrl+Shift+Y` が入っていること(他の拡張と競合すると空欄になるので、その場合はここで手動設定)

### 使い方(医師向け)

1. モバカルのカルテ記載画面で **居宅療養管理指導欄をクリック**(カーソルを入れる)
2. `Ctrl+Shift+Y`(Macは `Command+Shift+Y`)を押す
3. マウスカーソルが読み込み中表示になり、数秒〜十数秒で要約文が欄に入る
4. 既存の記載がある場合は上書き確認ダイアログが出る
5. 失敗時は画面右下に赤い小さな通知が出る(欄は変更されない)

## 4. テスト手順(テスト用患者で実施)

| # | 操作 | 期待結果 |
|---|---|---|
| 1 | カルテ本文にSOAPを書き、居宅療養管理指導欄にフォーカスしてショートカット | カーソルがくるくる→欄にスタブ文が入る |
| 2 | カルテ本文を空にして実行 | 「カルテ本文が空です」の赤通知。欄は変更されない |
| 3 | 居宅療養管理指導欄に文字がある状態で実行 | 上書き確認ダイアログ。キャンセルで何も起きない |
| 4 | 居宅療養管理指導欄以外(カルテ本文等)にフォーカスして実行 | 何も起きない(誤爆しない) |
| 5 | 複数患者ウィンドウを開き、片方で実行 | フォーカスしている患者の画面だけに書き込まれる |
| 6 | 記載後にモバカルで保存→再表示 | 書き込んだ内容が保存されている |

すべて通ったらPRD §7.1のTODO 2(activeElement実機確認)・5(複数ウィンドウ確認)を完了にする。

## 5. 本番切り替え

本番プロンプト・プリセット(12種、[presets.md](presets.md))は実装済み。切り替えは環境変数のみ:

1. Vercelの環境変数に `AZURE_ENDPOINT` / `AZURE_API_KEY` / `AZURE_DEPLOYMENT` が設定されていることを確認
2. `STUB_MODE` を削除(または `0` に)して再デプロイ
3. テスト用患者で §4 のテストを再実施(今度は実際のプリセット選択結果が返る)

## 6. トークンのローテーション(漏洩時・定期)

トークンが漏れてもAzureのAPIキーは漏れない(キーはVercel環境変数のみに存在)。被害は中継APIの不正利用によるAzure利用料増に限られる。

1. `openssl rand -hex 32` で新トークンを生成
2. Vercelの `EXTENSION_TOKEN` を更新して再デプロイ
3. `extension/config.js` を新トークンに書き換え、フォルダを再配布
4. 各端末で `chrome://extensions` → 拡張の「更新」ボタン(またはフォルダ差し替え後にリロード)

## 7. トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| ショートカットを押しても何も起きない | ①居宅療養管理指導欄にフォーカスが入っているか ②拡張インストール後にモバカルのタブをリロードしたか ③`chrome://extensions/shortcuts` でキーが割り当たっているか |
| 「認証に失敗しました」 | config.jsのトークンとVercelの`EXTENSION_TOKEN`が不一致 |
| 「中継APIに接続できませんでした」 | config.jsの`API_BASE_URL`が正しいか、Vercelがデプロイされているか |
| Chrome起動時に「デベロッパーモードの拡張機能を無効にする」と出る | 開発者モード配布の仕様。「キャンセル」で閉じればよい |
| 拡張が勝手に消えた | 拡張フォルダを移動/削除すると無効化される。フォルダを戻して再読み込み |

## 7. AI の切り替え(Azure OpenAI ⇔ Amazon Bedrock)

経緯と設計は [bedrock-migration-research.md](bedrock-migration-research.md) §7 を参照。拡張側の変更・再配布は不要。

1. 前提: zaimaru の terraform で kyotaku 用の OIDC プロバイダと IAM ロールが作成済みであること。Vercel の OIDC は「Team」発行者モードで、production 環境からだけ引き受けられる
2. 精度比較(切り替え前に必須): テスト患者のカルテを 1 件 1 ファイルで `eval/kartes/*.txt` に置き(`eval/` は gitignore 済み)、ユーザーが実行する:
   ```bash
   ! aws sso login --profile zaimaru
   ! AWS_PROFILE=zaimaru-prod node --env-file=.env.local tools/eval-providers.mjs eval/kartes
   ```
   不一致の行は人が読んで判定する。禁止ルール(寝たきりで5、NPPV 等の明記なしで9)の違反がないこと
3. Vercel の環境変数に `AWS_ROLE_ARN` を追加し、`LLM_PROVIDER=bedrock` に変更して再デプロイ
4. テスト用患者で §4 のテストを再実施
5. 戻すとき: `LLM_PROVIDER=azure` にして再デプロイ(Azure の環境変数は 2〜4 週間残す)
   - 実施記録: 2026-12-02 に 1〜4 を実施し、本番を bedrock に切り替えた(本番 API へ架空カルテ 2 件で HTTP 200 を確認)。
6. 2〜4 週間問題がなければ(目安: 2026-12-16〜12-30)、Azure の API キーを無効化 → 数日後に `AZURE_*` 環境変数とリソース `movacal-kyotaku-ai` を削除(リソース名を指定して単体で削除する)
