// 配布前にここだけ書き換える設定ファイル。
// トークンとURLは docs/setup.md の手順でVercel側と一致させること。
self.KYOTAKU_CONFIG = {
  // Vercelにデプロイした中継APIのベースURL(末尾スラッシュなし)
  API_BASE_URL: 'https://REPLACE-WITH-YOUR-PROJECT.vercel.app',
  // 中継APIの環境変数 EXTENSION_TOKEN と同じ値を設定する
  EXTENSION_TOKEN: 'e7d2f7703bfa51a3fbb6094e6e21a51bd51ebbdbd25854af978e869162d5f4e9',
  // 中継APIの応答待ちタイムアウト(ミリ秒)
  TIMEOUT_MS: 30000,
  // カルテ本文の安全弁(これを超えたら送信せずエラー)
  MAX_KARTE_CHARS: 20000
};
