# 居宅療養管理指導 自動要約

モバカル(s2.movacal.net)のカルテ記載画面で、居宅療養管理指導欄にフォーカスして
`Ctrl+Shift+Y` を押すと、カルテ本文からAIが要約文を生成して自動記載するChrome拡張。

```
Chrome拡張 (extension/) → Vercel中継API (api/summarize.js, 東京hnd1) → Azure OpenAI (東日本)
```

| パス | 内容 |
|---|---|
| `extension/` | Chrome拡張(Manifest V3)。配布時は `config.js` を書き換える |
| `api/summarize.js` | 中継API。スタブモード(`STUB_MODE=1`)でAzureなしでも動作確認可 |
| `docs/prd.md` | 仕様書(確定事項・残TODOを含む) |
| `docs/setup.md` | デプロイ・配布・テスト手順書 |

## 状態

- 実装済み: 拡張一式、中継API(認証・CORS・レートリミット・スタブモード)
- 未実装(意図的に後回し): 本番システムプロンプト(プリセット整理待ち)、Azure環境変数の設定

導入は [docs/setup.md](docs/setup.md) を参照。
