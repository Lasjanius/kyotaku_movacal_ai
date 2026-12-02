# 居宅療養管理指導 自動要約

モバカル(s2.movacal.net)のカルテ記載画面で、居宅療養管理指導欄にフォーカスして
`Ctrl+Shift+Y` を押すと、カルテ本文からAIが要約文を生成して自動記載するChrome拡張。

```
Chrome拡張 (extension/) → Vercel中継API (api/summarize.js, 東京hnd1) → Amazon Bedrock Nova 2 Lite (jp.、東京・大阪。本番) / Azure OpenAI (東日本。切り戻し用)
                                                                  ※ LLM_PROVIDER で切替
```

| パス | 内容 |
|---|---|
| `extension/` | Chrome拡張(Manifest V3)。配布時は `config.js` を書き換える |
| `api/summarize.js` | 中継API。`LLM_PROVIDER`(azure/bedrock)で AI を切替。スタブモード(`STUB_MODE=1`)で AI なしでも動作確認可 |
| `docs/prd.md` | 仕様書(確定事項・残TODOを含む) |
| `docs/presets.md` | プリセット12種の定義・適用条件・禁止ルール |
| `docs/setup.md` | デプロイ・配布・テスト手順書(AI の切替は §7) |
| `docs/bedrock-migration-research.md` | Azure → Bedrock 移行の調査・決定事項 |
| `tools/eval-providers.mjs` | Azure と Bedrock の精度比較スクリプト |

## 状態

- 実装済み: 拡張一式、中継API(認証・CORS・レートリミット・スタブモード)、本番プロンプト(プリセット番号選択方式)
- 残り: Vercelデプロイ+環境変数設定(setup.md §1)、実機テスト(同 §4)

導入は [docs/setup.md](docs/setup.md) を参照。
