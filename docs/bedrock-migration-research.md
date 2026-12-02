# Azure OpenAI → AWS Bedrock 置き換え調査レポート

調査日: 2026-12-01 ／ 対象: `kyotaku_movacal_ai`（main `fbdeb8d`）／ 実装: なし（調査のみ）

## 0. 結論（要約）

> **状況（2026-12-02）**: 本番を Bedrock（Nova 2 Lite）へ切り替え済み（PR #1）。Azure は切り戻し用に 2〜4 週間残し、その後停止する（setup.md §7）。

- **技術的には完全に置き換え可能。ハードなブロッカーはない。**
- Azure の利用は **Chat Completions 呼び出し1か所だけ**（`api/summarize.js`）。用途は「カルテ本文 → プリセット番号を JSON で返す分類」で、vision・embeddings・ストリーミング・ツール呼び出しは使っていない。
- ただし **同じモデル（gpt-4.1-mini）は Bedrock にない**ため、モデルの変更が必須。分類精度を再検証することが移行の主な作業になる。
- **採用方針（2026-12-01 ユーザー決定）: Amazon Nova 2 Lite（`jp.amazon.nova-2-lite-v1:0`）**。zaimaru の本番アカウントを共用し、zaimaru で実績のある構成（Converse API＋toolChoice）をそのまま使う。実装方針は §7.7 を参照。切り替え前に、Azure との精度比較を必ず行う。
- 旧推奨（参考）: **Claude Haiku 5.5（`jp.anthropic.claude-haiku-5-5`、東京⇔大阪の国内だけでルーティング）＋ 構造化出力 ＋ Vercel OIDC → IAM ロール ＋ データ保持モード `none`**。次点は Amazon Nova 2 Lite（`jp.`、zaimaru が本番の分類で使っている実績あり）。
- 移行前に必要な組織側の作業（技術的ブロッカーではない）: AWS アカウントの用意、Anthropic モデルの利用申請（use case 申請）、Service Quotas の確認、APPI 観点での委託先変更の再確認。
- 工数: **約 3〜5 人日**（コード変更は 1 日弱。残りは精度検証と AWS 側のセットアップ）。
- コスト: 1 リクエストあたり約 2.5〜3 倍（Haiku 4.5 jp）。ただし絶対額は月 1〜2 ドル程度で、どちらでも無視できる水準。

---

## 1. Azure 利用箇所の全量

リポジトリ全体（tracked 19 ファイル＋ `.env.local`・`.vercel/`）を `azure|openai|gpt|deployment|api-key|endpoint` で走査した。

### 1.1 コード（実際に動く箇所）

| ファイル:行 | 内容 | 種別 |
|---|---|---|
| `api/summarize.js:2` | コメント「Azure OpenAIで…要約を生成」 | コメント |
| `api/summarize.js:97-105` | `STUB_MODE=1` のとき Azure を呼ばない分岐（文言に "Azure OpenAI" を含む） | 文言 |
| `api/summarize.js:108-111` | 環境変数 `AZURE_ENDPOINT` / `AZURE_API_KEY` / `AZURE_DEPLOYMENT` の読み込みと未設定チェック | 環境変数 |
| `api/summarize.js:116` | `AZURE_API_VERSION`（既定値 `2025-01-01-preview`） | 環境変数 |
| `api/summarize.js:117-119` | エンドポイント URL `{endpoint}/openai/deployments/{deployment}/chat/completions?api-version=…` | エンドポイント |
| `api/summarize.js:120-135` | `fetch` で直接 REST 呼び出し。ヘッダ `api-key`（**API キー認証**）。body は `messages`(system+user)、`response_format: {type:'json_object'}`、`temperature: 0.2` | API 呼び出し |
| `api/summarize.js:137-143` | エラー時は HTTP ステータスのみ返す。応答は `data.choices[0].message.content` から読む | 応答形式 |
| `api/summarize.js:113-114` | `AbortController` による 25 秒のタイムアウト | 非機能要件 |

- **SDK・依存パッケージ: なし**（`package.json` に dependencies がない。素の `fetch` を使っている）
- **モデル**: `gpt-4.1-mini`（2025-04-14、デプロイ種別 GlobalStandard）／リソース `movacal-kyotaku-ai`（RG `movacal_kyotaku_ai`、東日本）— `docs/prd.md:156-157`
- **Vercel のリージョン**: `vercel.json:2` `hnd1`（東京）
- **拡張側（`extension/*`）は Azure に直接触れない**。接続先は Vercel の中継 API だけ（`extension/background.js:32`、`extension/manifest.json:40-42`）。そのため移行しても拡張の再配布は不要。

### 1.2 テスト

| ファイル:行 | 内容 |
|---|---|
| `test/summarize.test.mjs:1` | 「Azureはfetchをモック」 |
| `test/summarize.test.mjs:6-8` | ダミーの `AZURE_ENDPOINT` / `AZURE_API_KEY` / `AZURE_DEPLOYMENT` |
| `test/summarize.test.mjs:25-30` | `mockAzure()`: OpenAI 形式（`choices[0].message.content`）の応答をモック |

### 1.3 設定・秘密情報（git 管理外）

| 場所 | 内容 |
|---|---|
| `.env.local` | `AZURE_ENDPOINT` / `AZURE_API_KEY` / `AZURE_DEPLOYMENT` / `AZURE_API_VERSION`、`VERCEL_OIDC_TOKEN`（Vercel CLI が生成） |
| Vercel の環境変数 | 上記と同じ 4 つ（`docs/setup.md:31-34`） |

### 1.4 ドキュメント

| ファイル:行 | 内容 |
|---|---|
| `README.md:7` | 構成図「→ Azure OpenAI (東日本)」 |
| `README.md:13` | スタブモードの説明 |
| `docs/prd.md:22,26` | 構成図（「スウェーデン中部」と旧記載のまま）、abuse monitoring のオプトアウト推奨 |
| `docs/prd.md:95,130,147` | キーの扱い、環境変数（`AZURE_DEPLOYMENT` の記載が漏れている）、漏洩時の影響 |
| `docs/prd.md:156-158` | 使用モデルと移行の経緯 |
| `docs/prd.md:187,192,203,204` | 確定事項・残 TODO（スウェーデン中部の旧記載、abuse monitoring は未確認） |
| `docs/setup.md:31-34,37,97,103` | 環境変数の設定手順、確認手順 |

---

## 2. 用途ごとの Bedrock 対応可否

### 2.1 機能の対応表

| 現在使っている機能 | Azure（現状） | Bedrock での対応 | 判定 |
|---|---|---|---|
| Chat（system + user） | Chat Completions | Converse API／Chat Completions 互換（bedrock-mantle） | ◎ |
| JSON 出力 | `response_format: json_object` | **Structured outputs**（Converse の `outputConfig.textFormat`、JSON Schema 指定）。Claude 4.5 系は対応。2026-02 GA | ◎（むしろ厳密になる） |
| temperature | 0.2 | 指定可能 | ◎ |
| 25 秒タイムアウト | — | 通常は問題ない。ただし structured outputs は**スキーマ初回のコンパイルに最大約 90 秒**かかることがある（後述のリスク R2） | △ |
| vision／embeddings／ストリーミング／ツール | **不使用** | （Bedrock も対応しているが今回は関係なし） | — |
| 認証 | API キー（`api-key` ヘッダ） | ①Bedrock API キー（Bearer）②**IAM（SigV4）＋ Vercel OIDC フェデレーション**（推奨） | ◎ |

### 2.2 候補モデル（東京 ap-northeast-1 から呼ぶ場合）

| モデル | 東京からの提供形態 | Structured outputs | 備考 |
|---|---|---|---|
| **Claude Haiku 4.5**（推奨） | bedrock-runtime: **Geo `jp.anthropic.claude-haiku-4-5-20251001-v1:0`（東京・大阪のみ）**／Global。In-Region は不可。bedrock-mantle: **In-Region（東京単独）可** | ◎ 対応 | context 200K／出力最大 64K。日本語の医療文の読解力は gpt-4.1-mini と同等以上が見込める（要検証）。AWS Marketplace 経由で課金 |
| Amazon Nova 2 Lite | Geo `jp.amazon.nova-2-lite-v1:0`（東京・大阪）／Global | ✕ **非対応** | 安価だが、JSON はプロンプトで指示するしかない。現状の json_object より保証が弱い |
| gpt-oss-120b | 東京 In-Region 可（runtime／mantle） | モデルカードに記載なし | OpenAI 互換で移植は最も楽。ただし reasoning モデルで遅め、東京の単価は未確認 |
| gpt-4.1-mini（現行と同じモデル） | **提供なし**（Bedrock の OpenAI 系は open-weight の gpt-oss だけを確認） | — | 同じモデルのまま移行することはできない |

> Haiku 4.5 のモデルカードには「EOL no sooner than: 2026-10-16」とある（現在 Active、EOL 日は未定）。実装時には、より新しい Haiku 世代が東京（jp プロファイル）で使えるかを確認し、使えるならそちらを選ぶ。

### 2.3 データの所在・保持（APPI 観点）

- **現状の注意点**: Azure のデプロイ種別は **GlobalStandard** で、リソースは東日本にあっても**推論は世界中のデータセンターで処理されうる**。`docs/prd.md` の「東日本リージョン」という記載は、推論の処理場所までは保証しない。
- Bedrock の `jp.` プロファイルは **東京・大阪だけ**にルーティングされる（国内で完結）。東京単独に限定したい場合は bedrock-mantle の In-Region を使う。
- **保持（2026-12-01 訂正）**: 「Bedrock は保存しない」と言い切ることはできない。
  - Bedrock にはデータ保持モード（`none` / `default` / `aws_review` / `inherit`）がある。新規アカウントの既定は `inherit` で、モデルごとの既定値が適用される。
  - Claude Fable 5 / 5.1 / 5.2 は**全通信を最大 30 日保存**し、AWS の人手レビューの対象になる。OpenAI の一部モデルも、分類器に引っかかった通信を 30 日保存する。
  - `default` のモデルは「不正利用の検知のために保存しうる」とだけ書かれ、期間の記載がない。
  - Haiku 5.5・Haiku 4.5・Nova 2 Lite は、30 日保存のリストに**載っていない**。
  - 対策は、**アカウント（リージョン単位）で保持モードを `none` に設定する**こと。保存が必須のモデルを呼ぶとリクエストが拒否されるので、うっかり Fable 系を呼ぶ事故も防げる。zaimaru は `none` を本番で適用済み。
  - Haiku 5.5 が `none` に対応しているかは、bedrock-mantle の `GET /v1/models/anthropic.claude-haiku-5-5` の `allowed_modes` で確認する（未確認）。
  - どのモードでも、内容はモデル提供元（Anthropic）と共有されない、と AWS は明記している。
  - これで PRD 残 TODO #4（Azure abuse monitoring のプロンプト 30 日保持）に相当する懸念は解消できる。
- **委託先が Microsoft から AWS（＋ Marketplace 上の Anthropic 課金）に変わる**ため、2026-07-09 に行った APPI 上の確認をやり直す必要がある。

### 2.4 クォータ

- このマシンには AWS の認証情報がなく、アカウント固有の RPM/TPM は**確認できなかった**。モデルカードにも既定値の記載はない（Service Quotas コンソールを参照するよう案内されている）。
- 必要な量は**中継 API の上限が 20 RPM**（`api/summarize.js:10`）で、1 リクエストは約 2K トークン以下。最大でも約 40K TPM なので、既定クォータで足りる見込みは高い。新規アカウントは Anthropic モデルの既定値が低く設定されることがあるため、セットアップ時に `jp.` プロファイルの値を Service Quotas で確認する。
- Anthropic モデルは、初回利用時に **use case 申請**（モデルアクセスの有効化）が必要。

---

## 3. 「完全に置き換え可能か」の判定

**判定: 可能（条件付きでなく、技術的には全機能をカバーできる）**

技術的なブロッカーはない。以下は「移行の前提条件」と「リスク」。

### 前提条件（組織側の作業）
1. AWS アカウントと請求の準備（現状は認証情報なし＝未保有か、未設定）
2. Bedrock で Anthropic モデルのアクセスを有効化（use case 申請・Marketplace 購読）
3. APPI 上の委託先変更の確認（院内手続き。患者同意の文言が「Azure」と特定していないかも確認）

### リスクと対策
| # | リスク | 対策 |
|---|---|---|
| R1 | モデルが変わることでプリセットの選び方が変わる（寝たきりで #5、NPPV なしで #9 などの禁止ルールの守り方の差） | テスト用カルテ 20〜30 件で Azure と Bedrock の出力を並べて比較してから切り替える。#9 はサーバー側の二重ガードがあるため影響は小さい |
| R2 | Structured outputs の初回スキーマコンパイル（最大約 90 秒）が 25 秒タイムアウトを超える | (a) デプロイ後にウォームアップのリクエストを 1 回送る、または (b) structured outputs を使わずにプロンプトで JSON を指示し、既存のパース処理と番号の検証で受ける（現行の json_object と同等の保証水準） |
| R3 | 日本語のトークン数がトークナイザの違いで増える | コストへの影響は §5 の通り軽微 |
| R4 | Haiku 4.5 の EOL | 実装時に後継の Haiku 世代を選ぶ。モデル ID を環境変数に出しておけば差し替えはデプロイ不要 |

### 代替案
- **A. 併用（推奨する移行方法）**: 環境変数 `LLM_PROVIDER=azure|bedrock` で切り替えられるようにし、Azure をフォールバックとして 2〜4 週間残す。問題があれば環境変数を戻すだけで切り戻せる。
- **B. 最小改修**: bedrock-mantle の OpenAI 互換 Chat Completions（`https://bedrock-mantle.ap-northeast-1.api.aws/v1/chat/completions`、Bearer の API キー）に URL・ヘッダ・モデル名だけ差し替える。東京 In-Region の Haiku 4.5 が使え、コードの差分は最小。ただし長期有効の API キーは AWS が非推奨としており、mantle 経由での Claude の JSON 強制は未確認。
- **C. 別サービス**: Anthropic API を直接使う、または Google Vertex AI（東京）を使う。今回の要件（AWS に寄せる）からは外れるため参考まで。

---

## 4. 移行手順案と工数

| # | 作業 | 工数 |
|---|---|---|
| 1 | AWS 準備: アカウント、Bedrock の Anthropic アクセス有効化、Service Quotas の確認、課金アラート（Budgets）の設定 | 0.5 日 |
| 2 | 認証: IAM に Vercel の OIDC プロバイダを登録し、`bedrock:InvokeModel` を `jp.` プロファイルと対象の基盤モデル ARN に限定したロールを作る。Vercel に `AWS_ROLE_ARN` / `AWS_REGION=ap-northeast-1` を設定（`.vercel` には既に `VERCEL_OIDC_TOKEN` があり、OIDC は有効になっている） | 0.5 日 |
| 3 | 実装: `@aws-sdk/client-bedrock-runtime` と `@vercel/functions`（OIDC 資格情報）を追加し、Converse 呼び出しと `LLM_PROVIDER` の切り替えを実装。応答は `output.message.content[0].text` から読む。エラーは引き続きステータスだけ返す | 0.5 日 |
| 4 | テスト: `mockAzure` を provider 別のモックに分け、Bedrock 形式の応答・エラー・タイムアウトのケースを追加 | 0.5 日 |
| 5 | **精度検証**: 匿名化またはテスト患者のカルテ 20〜30 件で、Azure と Bedrock の出力を並べて比較する（一致率と禁止ルール違反の有無）。必要ならプロンプトを調整 | 1〜2 日 |
| 6 | 本番切り替え: Vercel で `LLM_PROVIDER=bedrock` に変更 → テスト患者で E2E → 医師数名で試行 | 0.5 日 |
| 7 | 後片付け（2〜4 週間後）: Azure のキーを無効化し、リソースを削除（他プロジェクトを巻き込まないよう RG 単位で慎重に）。README・PRD・setup.md を更新 | 0.5 日 |
| | **合計** | **約 3〜5 人日** |

拡張（`extension/`）の変更と再配布は**不要**（中継 API の I/F は変わらない）。

---

## 5. コストとレイテンシ

### 5.1 前提
- 入力: system プロンプト（日本語・約 1,000 文字）＋カルテ 1 回分 ≒ **約 1,500 トークン**。出力: `{"preset_ids":[..],"reason":"…"}` ≒ **約 60 トークン**
- 利用量の仮定: 医師数名 × 1 日 30 件 × 22 日 ≒ **月 660 リクエスト**

### 5.2 単価と試算（USD／100 万トークン、オンデマンド Standard）

| モデル | 入力 | 出力 | 1 リクエスト | 月 660 件 |
|---|---|---|---|---|
| Azure gpt-4.1-mini（現行、Global） | 0.40 | 1.60 | 約 $0.0007 | 約 $0.46 |
| Bedrock Claude Haiku 4.5（Global） | 1.00 | 5.00 | 約 $0.0018 | 約 $1.2 |
| **Bedrock Claude Haiku 4.5（jp、Global より +10%）** | 1.10 | 5.50 | **約 $0.0020** | **約 $1.3** |
| Bedrock Nova 2 Lite（jp） | 0.396 | 3.311 | 約 $0.0008 | 約 $0.53 |
| Bedrock gpt-oss-120b | 東京の単価は未確認（シドニーは 0.1545／0.618） | | 約 $0.0003 | 約 $0.2 |

- Azure の単価は公開されている定価を記載した（契約の割引は未確認）。Haiku 4.5 の jp プロファイルが +10% であることは AWS の公式ブログで確認した。Nova 2 Lite の jp 単価は第三者の集計で、AWS 公式ページの数値では未確認。
- **結論: 単価は 2.5〜3 倍になるが、絶対額は月 1〜2 ドル程度で、判断材料としての重みは小さい**。トークン漏洩時の被害額の上限（20 RPM × 24 時間 ≒ 2.9 万件 ≒ Haiku jp で約 $58／日）は Azure（約 $20／日）より高くなるため、AWS Budgets のアラートを設定しておく。

### 5.3 レイテンシ
- **ネットワーク**: Vercel hnd1（東京）→ Azure 東日本（東京）と、Vercel hnd1 → Bedrock の jp（東京か大阪）は同程度。大阪に振り分けられた場合の増加は 10ms 前後。ただし現行の Azure は GlobalStandard のため、推論が海外で行われて遅延が増えることもありうる。
- **モデル**: gpt-4.1-mini も Haiku 4.5 も低レイテンシ帯のモデルで、出力は約 60 トークンと短い。体感はどちらも **1〜2 秒程度**と見込まれ、差は小さい（実測は手順 5 の精度検証で同時に取る）。gpt-oss-120b は reasoning があるぶん遅くなりやすい。
- **注意**: structured outputs のスキーマ初回コンパイル（最大約 90 秒）だけは例外（リスク R2）。

---

## 7. 改訂: モデル選定と実装アドバイス（2026-12-01、zaimaru の知見を反映）

### 7.1 モデル選定

| 候補 | 東京からの呼び方 | JSON の強制 | 単価（入力／出力、100万トークンあたり） | 根拠と実績 | 判定 |
|---|---|---|---|---|---|
| **Claude Haiku 5.5**（2026-10-07 公開、EOL は 2027-10 以降） | `jp.anthropic.claude-haiku-5-5`（bedrock-runtime のみ。mantle は東京非対応） | 構造化出力 ◎ | $0.10／$0.50（Anthropic 直販。Bedrock の jp 価格は要確認、Global より約 +10% が通例） | モデルカードで対応を確認。分類での実績はなし | **第一候補** |
| Amazon Nova 2 Lite | `jp.amazon.nova-2-lite-v1:0` | 構造化出力は非対応。toolChoice で代替 | $0.40／$3.31（第三者の集計） | **zaimaru が本番の分類で使用**（27 カテゴリ×80 件で 75/80、応答 0.4〜1.6 秒） | 次点（比較評価の対照） |
| Claude Haiku 4.5（旧案） | `jp.`（期日 2026-10 を過ぎた EOL 候補） | ◎ | $1.00／$5.00 | — | 見送り |
| Sonnet 5.5 | 東京からは Global のみ | ◎ | $2／$10 | 国内で処理を完結できない | 候補外 |
| Fable 5 系 | — | — | — | 30 日の保存が必須で、保持モード `none` と両立しない | 候補外 |

方針: 精度検証（§4 の手順 5）で **Haiku 5.5 と Nova 2 Lite を同じテストセットにかけ**、現行の Azure の出力と比べて決める。費用はどちらも月 $1 未満の見込みなので、精度と禁止ルールの守り方で選ぶ。

### 7.2 Haiku 5.5 の呼び出し方

- SDK は `@anthropic-ai/bedrock-sdk` の `AnthropicBedrock`（bedrock-runtime 向け）を使う。リージョンは `ap-northeast-1`、モデルは `jp.anthropic.claude-haiku-5-5`。
  - Nova も比べるなら、`@aws-sdk/client-bedrock-runtime` の Converse で両方を呼ぶ方法もある（zaimaru はこちらを使用）。
- JSON の形は `output_config.format` の JSON Schema で強制する。`preset_ids` は 1〜11 の整数の配列（最大 2 個）、`reason` は文字列、`additionalProperties: false`。サーバー側の番号検証と #9 の二重ガードはそのまま残す。
- **thinking は無効**にする: `thinking: {type: "disabled"}` と `output_config.effort: "low"` を指定する（Haiku 5.5 は thinking が既定で有効。無効にできるのは effort が high 以下のときだけ）。
- **`temperature` は削除**する（Haiku 5.5 は既定値以外を送ると 400 エラーになる）。`max_tokens` は 256 程度にする。
- `stop_reason` が `refusal` / `max_tokens` のときは 502 にする（不完全な JSON を採用しない）。
- 構造化出力の初回のスキーマコンパイル（最大約 90 秒）は、zaimaru でも実測されていない。デプロイ後のウォームアップで初回の遅さを実測する。25 秒を超えるなら、toolChoice 方式（zaimaru の実績のある方式。ツール 1 本に enum を付け、ツール名と値が完全一致したときだけ採用）に切り替える。

### 7.3 IAM（zaimaru の実装をそのまま流用できる）

- アクションは `bedrock:InvokeModel` だけ（`bedrock:Converse` というアクションは存在しない）。
- Resource は次の 2 種類。
  - `jp.` の推論プロファイル ARN
  - **東京と大阪、両方の基盤モデル ARN**（`jp.` を外した素のモデル ID）。どちらかが欠けると AccessDenied になる。
- 基盤モデル側の許可には条件 `bedrock:InferenceProfileArn` を付ける。`jp.` プロファイル経由の呼び出しだけが通り、`global.`（国外にも流れる）は IAM で拒否される。国内完結を権限の面でも担保できる。
- 信頼ポリシーは Vercel の OIDC で、プロジェクトと本番環境に限定する。長期キー（Bedrock API キー）は使わない。

### 7.4 ログと保持

- 保持モードを `ap-northeast-1` と `ap-northeast-3` の両方で `none` に設定する（宛先が大阪にもなるため）。
- Bedrock の model invocation logging を使う場合は、本文の配信（`text_data_delivery_enabled` など）を全モダリティで無効にし、メタデータだけにする。
- SDK のエラーをログに出すときは name・status・requestId だけにし、`error.message` は出さない（本文が混ざりうるため）。現行コードの「console.log 原則禁止」とも整合する。

### 7.5 法務（APPI／3省2ガイドライン）

- zaimaru の整理文書が叩き台に使える。
  - `docs/designs/377-appi-art23-25-vs-aws-dpa.md` §2-8・§2-7・§1-4
  - `docs/compliance/answers/safeguards-summary.md` §5・§8
  - `docs/compliance/answers/responsibility-matrix.md` §3.1
- zaimaru にはない論点が 2 つある。
  - 本件は Vercel（hnd1）が中継するので、Vercel 側の処理・保存・サブプロセッサの整理が別途必要。
  - カルテ全文を送るので、送信範囲を定義する必要がある。
- 個人情報保護法 27 条（委託か第三者提供か）の位置づけは、zaimaru でも弁護士の確認待ち。結論として流用しないこと。
- 「`jp.` は日本国内のみ」と明言した公式文書は特定できていない。モデルカードの宛先表（東京・大阪）に依拠していることを明記しておく。

### 7.6 AWS アカウントと CLI（2026-12-01 決定）

- **アカウント**: zaimaru の本番アカウントを共用する（ユーザーの裁定。一緒に販売する予定のため）。
- **条件**: zaimaru の許可範囲を変えないこと。zaimaru の IAM は `jp.` プロファイルと Nova 2 Lite だけに絞ってあり、対外文書にもそう書いている。kyotaku 用には**別の IAM ロール**（Vercel OIDC が引き受けるもの）と、別の許可先を追加する。
- **保持モード**: `none` はアカウント単位の設定で、東京・大阪は zaimaru が設定済み（zaimaru 377 設計書の (a-2)）。kyotaku で追加の設定は不要。
- **Claude を使う場合に増える作業**: 共用アカウントで Anthropic モデルを新たに有効化する（use case 申請・Marketplace）。zaimaru の対外文書の「AI の利用」の記述との整合も取る。Nova 2 Lite なら、どちらも不要。モデル比較の材料に加える。
- **CLI**: IAM Identity Center（SSO）を使う。
  - ログインは、ユーザーが `! aws sso login --profile zaimaru` を打つ。
  - 本番の資源には `--profile zaimaru-prod`（リージョン `ap-northeast-1`）でアクセスする。
  - Claude が本番アカウントで CLI を打つには、読み取りでもこのセッションでの許可文が要る。書き込みは `!` 用のスクリプトにする。
  - アカウント ID と ARN の実値は出力にも文書にも出さない。

### 7.7 Nova 2 Lite 採用時の実装方針

- **採用の理由**: 共用アカウントで有効化済みで、zaimaru の対外文書と保持モード `none` の前提にも収まる。Anthropic の利用申請や文書の改訂が要らない。分類での本番実績がある。費用は月 $1 未満。
- **SDK**: `@aws-sdk/client-bedrock-runtime` の `ConverseCommand`。認証は Vercel OIDC（`@vercel/functions` の AWS 資格情報）で、kyotaku 専用の IAM ロールを引き受ける。
- **JSON の強制**: Nova 2 Lite は構造化出力に**非対応**。代わりに `toolConfig` でツールを 1 本（例: `select_presets`）定義し、`toolChoice: { tool: { name: 'select_presets' } }` で呼び出しを強制する。
  - 入力スキーマ: `preset_ids` は `enum: [1..11]` の整数の配列（maxItems 2）、`reason` は文字列。
  - 採用条件: 返ってきたツール名が一致し、値がスキーマに合うときだけ採用する。合わなければ 502 にする。
  - これは zaimaru の方式と同じ。サーバー側の番号検証、#9 の二重ガード、既定 #2 へのフォールバックは今のまま残す。
- **推論設定**: reasoning は既定で off のまま使う。`inferenceConfig: { temperature: 0.2, maxTokens: 256 }`。
- **IAM**（§7.3 と同じ形）: `bedrock:InvokeModel` だけを許可する。対象は `jp.amazon.nova-2-lite-v1:0` のプロファイル ARN と、東京・大阪の `amazon.nova-2-lite-v1:0` の基盤モデル ARN。`bedrock:InferenceProfileArn` の条件を付ける。
- **切り替え**: `LLM_PROVIDER=azure|bedrock` で切り替え、Azure を 2〜4 週間フォールバックとして残す。
- **精度検証**: テストカルテ 20〜30 件で Azure（gpt-4.1-mini）と比較する。見るのは一致率、禁止ルール（寝たきりで #5・NPPV の記載なしで #9）の違反の有無、応答時間。差が大きければ Haiku 5.5 を再検討する。
- **工数**: §4 の見積もりから、Anthropic の利用申請の分が減る。**約 3〜4 人日**。

### 7.8 事前確認の結果（2026-12-01、zaimaru-prod で読み取りのみ）

| 項目 | 結果 |
|---|---|
| `jp.amazon.nova-2-lite-v1:0` | ACTIVE。宛先は ap-northeast-1 と ap-northeast-3 の 2 か所だけ（国内で完結） |
| 基盤モデル（東京） | ACTIVE、`AUTHORIZED`／利用規約 `AVAILABLE`。呼び出し方は推論プロファイル経由のみ（`INFERENCE_PROFILE`） |
| 基盤モデル（大阪） | 大阪リージョンからの直接参照は `invalid identifier`。推論プロファイルの宛先としてのみ使われる（IAM の Resource には大阪の基盤モデル ARN を入れる） |
| 保持モード | 東京・大阪ともに `none`（2026-09-11 設定済み） |
| クォータ（東京、zaimaru と共有） | 国内の推論プロファイル経由で 2,000 回／分・800 万トークン／分、1 日 2.16 億トークン。kyotaku の上限 20 回／分に対して十分 |
| IAM の OIDC プロバイダ | **0 件**。Vercel 用の OIDC プロバイダを新しく作る必要がある |

### 7.9 プロンプトとガードの比較実験（2026-12-02、Nova 2 Lite）

- **テストセット**: 架空のカルテだけを使った（`eval/` は gitignore 済み）。
  - 設計用 20 件（`eval/kartes`）と、検証用 8 件（`eval/holdout`。設計後に作成）。
  - 正解の付け方は 2 つ。期待値＝1 番目に来るべき番号、許容集合＝根拠があると言える番号。
  - 違反＝許容集合の外の番号を出すこと。
- **実験のやり方**: `tools/experiment-bedrock.mjs` で 12 の変種を各 3〜5 回ずつ回した。
- **キーワードガード（+G）の中身**: #9 は NPPV 等の明記が必須。#2 は水分制限・飲水制限で除外。#5 は寝たきり・全介助等で除外（「寝たきりではない」は除外しない）。#7・#8・#10 は機器・処置の記載が必須。

| 変種 | 設計 | 設計+G | 検証 | 検証+G | 応答時間の中央値 |
|---|---|---|---|---|---|
| A 現行 | 56/60 違反7 | 59/60 違反1 | 15/24 違反3 | 18/24 違反0 | 0.86 秒 |
| B 推論 ON（low） | 58/60 違反1 | 58/60 違反1 | 23/24 違反0 | 23/24 違反0 | 3.1 秒 |
| C 空配列を許す | 60/60 違反3 | 60/60 違反0 | 21/24 違反0 | 21/24 違反0 | 0.68 秒 |
| D 判断例 3 つ（few-shot） | 60/60 違反0 | 60/60 違反0 | 18/24 違反0 | 18/24 違反0 | 0.71 秒 |
| E 原文の引用を必須化 | 58/60 違反12 | 58/60 違反7 | 17/24 違反2 | 17/24 違反2 | 0.82 秒 |
| **F 事実チェックリスト** | 58/60 違反0 | 58/60 違反0 | **24/24 違反0** | 24/24 違反0 | 1.19 秒 |
| G temperature 0 | 57/60 違反5 | 60/60 違反0 | 15/24 違反3 | 18/24 違反0 | 0.67 秒 |
| H 3 回投票 | 57/60 違反6 | 60/60 違反0 | 15/24 違反3 | 18/24 違反0 | 0.87 秒 |
| I C＋E＋推論 | 56/60 違反10 | 56/60 違反8 | 22/24 違反2 | 22/24 違反2 | 4.1 秒 |
| J C＋E＋F | 57/60 違反1 | 57/60 違反1 | 24/24 違反0 | 24/24 違反0 | 1.24 秒 |
| F（5 回反復） | 95/100 違反1 | 95/100 違反1 | 40/40 違反0 | 40/40 違反0 | 1.11 秒 |

- **採用**: F（事実チェックリスト）＋キーワードガード。
  - F の方式: モデルに、まず 13 項目（各プリセットの条件、寝たきり、水分制限）を true/false で判定させてから番号を選ばせる。判定と矛盾する番号はサーバーで捨てる。
  - キーワードガードは `buildResult` に入れたので、Azure 側にも効く。
  - F の失敗は 2 種類だけ。04（心不全で #2,#4 の順。両方とも根拠はある）と、5 回中 1 回の 02（#1 を追加）。
- **不採用**:
  - D（few-shot）は設計用には効いたが、検証用で崩れた（過学習）。
  - E（引用）は、もっともらしい引用で根拠のない番号を通してしまい、逆効果だった。
  - 推論（B・I）は 3〜4 秒と遅く、F に及ばない。
- **出力上限**: チェックリストの分だけ出力が増える。`maxTokens` を 256 にすると打ち切り（502）が出たので、512 にした。
- **Azure との最終比較**（`tools/eval-providers.mjs`）:
  - 設計用: Azure 19/20（13 で根拠のない #11）、Bedrock 19/20（04 の順序）。
  - 検証用 8 件: Bedrock は全件妥当。Azure は h03 で根拠の弱い #3。
  - 応答時間の中央値は、どちらも約 1.3 秒。
- **未解決**: 水分制限中で該当なしのカルテ（h03）では、既定 #2 のフォールバックで「水分補給」が記載される。presets.md の禁止ルール 3 の注記を参照。

## 6. 未確認事項（実装前に確認する）
1. 自院の AWS アカウントでの `jp.` プロファイルの既定クォータ（Service Quotas）
2. 東京で `jp.anthropic.claude-haiku-5-5` が使えるか（AWS のドキュメント間で記載が食い違っている。`aws bedrock get-inference-profile --region ap-northeast-1` で確認）、Bedrock での jp 単価、保持モード `none` への対応（`allowed_modes`）
2b. 構造化出力の初回コンパイルにかかる時間の実測（25 秒以内に収まるか）
3. bedrock-mantle 経由で Claude に JSON 出力を強制できるか（代替案 B を採る場合のみ）
4. Bedrock のデータ保持の記載と、APPI 上の委託先変更に関する院内確認

## 参考資料
- [Claude Haiku 4.5 model card（Amazon Bedrock）](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-4-5.html)
- [Amazon Nova 2 Lite model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html)
- [gpt-oss-120b model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-oss-120b.html)
- [Structured outputs（Bedrock User Guide）](https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html) ／ [GA 告知 2026-02](https://aws.amazon.com/about-aws/whats-new/2026/02/structured-outputs-available-amazon-bedrock)
- [Japan cross-Region inference for Claude Sonnet 4.5 / Haiku 4.5](https://aws.amazon.com/blogs/machine-learning/introducing-amazon-bedrock-cross-region-inference-for-claude-sonnet-4-5-and-haiku-4-5-in-japan-and-australia) ／ [日本語版](https://aws.amazon.com/jp/blogs/news/amazon-bedrock-now-supports-japan-cross-region-inference)
- [Bedrock Chat Completions（bedrock-mantle）](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions-mantle.html)
- [Bedrock API keys](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html) ／ [Vercel OIDC → AWS](https://vercel.com/docs/oidc/aws)
- [Amazon Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) ／ [Nova 2 Lite jp 単価（第三者集計）](https://www.getmaxim.ai/bifrost/llm-cost-calculator/provider/bedrock/model/jp.amazon.nova-2-lite-v1-0)
