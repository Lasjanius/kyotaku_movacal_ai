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

// ─── システムプロンプト ──────────────────────────────────────
// TODO(ひびき): プリセット整理後にここを差し替える。
// プリセット一覧(全文+適用条件)と文字数目安を含めた本番プロンプトにする。
const SYSTEM_PROMPT = `あなたは在宅医療のカルテから、ケアマネジャー向けの居宅療養管理指導の文章を作成するアシスタントです。
カルテはSOAP形式(S/O/A/P、#付き病名リスト)を想定しますが、自由形式でも読める範囲で対応してください。
カルテに書かれている事実のみを使用し、推測や創作は禁止です。
必ず次のJSON形式で出力してください: {"preset": "選択したプリセット名", "summary": "要約文"}
(暫定: プリセット一覧は未設定のため、presetには "default" を入れてください)`;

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
    const url =
      `${AZURE_ENDPOINT.replace(/\/$/, '')}/openai/deployments/${AZURE_DEPLOYMENT}` +
      '/chat/completions?api-version=2024-06-01';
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
    if (typeof parsed?.summary !== 'string' || !parsed.summary.trim()) {
      return res.status(502).json({ error: 'AIの応答に要約文が含まれていません' });
    }

    return res.status(200).json({
      summary: parsed.summary,
      preset: typeof parsed.preset === 'string' ? parsed.preset : 'unknown'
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
