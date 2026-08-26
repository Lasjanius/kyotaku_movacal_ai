// POST /api/summarize — モバカル拡張専用の中継API
// カルテ本文を受け取り、Azure OpenAIで居宅療養管理指導の要約を生成して返す。
// 重要: カルテ本文をログに出さないこと(PRD §5.3)。console.logは本文以外でも原則使わない。

const MAX_KARTE_CHARS = 20000;

// ─── レートリミット(簡易・インスタンス内メモリ) ─────────────────
// ウォームインスタンス単位のため厳密ではないが、トークン漏洩時の
// コスト被害を抑える目的(PRD §5.3)には十分。
const RATE_LIMIT = 20; // 1分あたり
let requestTimes = [];

function rateLimited() {
  const now = Date.now();
  requestTimes = requestTimes.filter((t) => now - t < 60_000);
  if (requestTimes.length >= RATE_LIMIT) return true;
  requestTimes.push(now);
  return false;
}

// ─── プリセット定義(docs/presets.md と同期を保つこと) ──────────
// AIは番号のみを選び、文章はここからサーバー側で組み立てる。
// これにより「一字一句そのまま」がコードで保証される。
const PRESETS = {
  1: '口腔ケアをご検討ください',
  2: '水分補給をこまめに行なってください',
  3: '胃腸の変化に注意してください',
  4: '呼吸状態の変化に注意してください',
  5: '転倒に注意してください',
  6: '誤嚥に注意してください',
  7: '胃瘻の扱いに注意してください',
  8: '尿カテーテルの扱いに注意してください',
  9: '人工呼吸器の取り扱いに注意してください',
  10: '吸痰の取り扱いに注意してください',
  11: 'エアコンの温度に注意してください'
};
// AIが「該当なし」(空配列)を返したとき、または全候補がガードで除外されたときに入れる既定プリセット
// (2026-08-26確定: 特記事項のないカルテでも空欄・エラーにせず #2 を記載する)
const DEFAULT_PRESET_ID = 2;

const SYSTEM_PROMPT = `あなたは在宅医療のカルテを読み、ケアマネジャー向け「居宅療養管理指導」の注意事項プリセットを選ぶ分類器です。

# プリセット一覧(番号: 文面 — 適用条件)
1: 口腔ケアをご検討ください — 口腔内の問題、経口摂取低下、誤嚥性肺炎の既往・リスク
2: 水分補給をこまめに行なってください — 脱水・飲水不足、夏季の発汗、利尿薬使用
3: 胃腸の変化に注意してください — 便秘・下痢・嘔気・腹痛など消化器症状、消化器疾患
4: 呼吸状態の変化に注意してください — 呼吸器疾患・心不全・肺炎後・SpO2低下など
5: 転倒に注意してください — 歩行・移動が可能で、ふらつき・筋力低下・転倒歴がある
6: 誤嚥に注意してください — 嚥下機能低下、むせ、誤嚥性肺炎の既往・リスク
7: 胃瘻の扱いに注意してください — 胃瘻(PEG)・経管栄養の記載がある
8: 尿カテーテルの扱いに注意してください — 尿道カテーテル・膀胱留置カテーテルの記載がある
9: 人工呼吸器の取り扱いに注意してください — NPPV・IPPV・BiPAPのいずれかが明記されている場合のみ
10: 吸痰の取り扱いに注意してください — 喀痰吸引(吸痰・サクション)の実施・必要性の記載がある
11: エアコンの温度に注意してください — 熱中症リスク、室温管理の必要性、猛暑・寒波への言及

# 選択ルール
- カルテはSOAP形式(S/O/A/P、#付き病名)を想定するが、自由形式でも読める範囲で対応する
- カルテに書かれている事実のみに基づいて選ぶ(推測・創作の禁止)
- 明確に該当するものが複数あれば2つ、そうでなければ1つ(最大2つ)
- 2つの場合は患者の現在の状態にとって重要な順に並べる
- 禁止: 寝たきり(自力で歩行・移動しない)患者に 5 を選ばない
- 禁止: NPPV・IPPV・BiPAPの明記がないカルテで 9 を選ばない
- 判断がつかない場合は、カルテの主病態に最も関連する1つを選ぶ

# 出力形式
次のJSONのみを出力する: {"preset_ids": [番号], "reason": "選択理由(1文)"}`;

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POSTのみ受け付けます' });
  }

  // 認証(共有シークレット)
  const token = req.headers['x-extension-token'];
  if (!process.env.EXTENSION_TOKEN || token !== process.env.EXTENSION_TOKEN) {
    return res.status(401).json({ error: '認証に失敗しました' });
  }

  if (rateLimited()) {
    return res.status(429).json({ error: 'リクエストが多すぎます。少し待ってから再実行してください' });
  }

  // 入力検証
  const karte = req.body?.karte;
  if (typeof karte !== 'string' || !karte.trim()) {
    return res.status(400).json({ error: 'カルテ本文が空です' });
  }
  if (karte.length > MAX_KARTE_CHARS) {
    return res.status(413).json({ error: `カルテ本文が長すぎます(${MAX_KARTE_CHARS}字以内)` });
  }

  // スタブモード: Azureを呼ばず固定文を返す(プロンプト確定前のE2Eテスト用)
  if (process.env.STUB_MODE === '1') {
    return res.status(200).json({
      preset: 'stub',
      summary:
        '【テスト出力】これはスタブモードの固定文です。Azure OpenAIは呼ばれていません。' +
        `カルテ本文(${karte.length}字)は正常に受信されました。`
    });
  }

  // Azure OpenAI呼び出し
  const { AZURE_ENDPOINT, AZURE_API_KEY, AZURE_DEPLOYMENT } = process.env;
  if (!AZURE_ENDPOINT || !AZURE_API_KEY || !AZURE_DEPLOYMENT) {
    return res.status(500).json({ error: 'サーバー設定が不完全です(Azure環境変数が未設定)' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const apiVersion = process.env.AZURE_API_VERSION || '2025-01-01-preview';
    const url =
      `${AZURE_ENDPOINT.replace(/\/$/, '')}/openai/deployments/${AZURE_DEPLOYMENT}` +
      `/chat/completions?api-version=${apiVersion}`;
    const azureRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': AZURE_API_KEY
      },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: karte }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2
      }),
      signal: controller.signal
    });

    if (!azureRes.ok) {
      // Azureのエラー詳細はクライアントに返さない(ステータスのみ)
      return res.status(502).json({ error: `AIサービスでエラーが発生しました (HTTP ${azureRes.status})` });
    }

    const data = await azureRes.json();
    const content = data?.choices?.[0]?.message?.content;
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return res.status(502).json({ error: 'AIの応答を解釈できませんでした' });
    }

    // 番号→定型文の組み立て(文面が一字一句そのままであることをコードで保証)
    let ids = Array.isArray(parsed?.preset_ids) ? parsed.preset_ids : [];
    ids = [...new Set(ids.map(Number))].filter((id) => PRESETS[id]);
    // 二重ガード: NPPV/IPPV/BiPAPの明記がなければ #9(人工呼吸器)を除外
    if (!/NPPV|IPPV|BiPAP/i.test(karte)) {
      ids = ids.filter((id) => id !== 9);
    }
    ids = ids.slice(0, 2); // 最大2つ
    // 空なら既定プリセットにフォールバック(fallback: true で応答に明示。拡張側は無視してよい)
    const fallback = ids.length === 0;
    if (fallback) ids = [DEFAULT_PRESET_ID];

    return res.status(200).json({
      summary: ids.map((id) => PRESETS[id]).join('\n'),
      preset: ids.join(','),
      ...(fallback ? { fallback: true } : {})
    });
  } catch (e) {
    if (e.name === 'AbortError') {
      return res.status(504).json({ error: 'AIサービスの応答がタイムアウトしました' });
    }
    return res.status(502).json({ error: 'AIサービスに接続できませんでした' });
  } finally {
    clearTimeout(timer);
  }
}

function setCorsHeaders(res) {
  // 拡張のオリジンのみ許可(PRD §5.3)。ALLOWED_ORIGIN例:
  // chrome-extension://klnbkadiabgabkbhfpdagfmohgkcihkk
  const origin = process.env.ALLOWED_ORIGIN || '';
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Extension-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
}
