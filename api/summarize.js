// POST /api/summarize — モバカル拡張専用の中継API
// カルテ本文を受け取り、AI(Azure OpenAI または Amazon Bedrock)で居宅療養管理指導の要約を生成して返す。
// どちらを使うかは環境変数 LLM_PROVIDER(azure|bedrock、既定 azure)で切り替える(docs/bedrock-migration-research.md §7.7)。
// 重要: カルテ本文をログに出さないこと(PRD §5.3)。console.logは本文以外でも原則使わない。

import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { awsCredentialsProvider } from '@vercel/functions/oidc';

const MAX_KARTE_CHARS = 20000;
const TIMEOUT_MS = 25_000;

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
export const PRESETS = {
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
const PRESET_IDS = Object.keys(PRESETS).map(Number);
// AIが「該当なし」(空配列)を返したとき、または全候補がガードで除外されたときに入れる既定プリセット
// (2026-08-26確定: 特記事項のないカルテでも空欄・エラーにせず #2 を記載する)
const DEFAULT_PRESET_ID = 2;

export const SYSTEM_PROMPT_BASE = `あなたは在宅医療のカルテを読み、ケアマネジャー向け「居宅療養管理指導」の注意事項プリセットを選ぶ分類器です。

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
- 禁止: 水分制限・飲水制限の記載があるカルテで 2 を選ばない
- 判断がつかない場合は、カルテの主病態に最も関連する1つを選ぶ`;

// Azure(JSON mode)向け。本番で使ってきた文面と同一に保つ
const AZURE_SYSTEM_PROMPT = `${SYSTEM_PROMPT_BASE}

# 出力形式
次のJSONのみを出力する: {"preset_ids": [番号], "reason": "選択理由(1文)"}`;

// Bedrock(ツール呼び出しで出力を縛る)向け
export const BEDROCK_SYSTEM_PROMPT = `${SYSTEM_PROMPT_BASE}

# 寝たきりの判断(5 の禁止ルールの補足)
- 「寝たきり」「全介助」「ベッド上の生活」「自力での移動なし」などの記載があれば寝たきりとみなし、5 を選ばない
- ベッドからのずり落ち・転落の心配は、転倒(5)の根拠にしない

# 出力形式
結果は必ず select_presets ツールで返す。preset_ids に番号(重要な順、最大2つ)、reason に選択理由(1文)を入れる。

# 手順
ツールの各項目(true/false)をカルテの記載事実だけで先に判定し、true の項目に対応するプリセットだけから選ぶ。`;

const BEDROCK_TOOL_NAME = 'select_presets';
// 事実チェックリスト方式(2026-12-02 実験で採用。docs/bedrock-migration-research.md §7.9)
// モデルにまずカルテの事実を項目ごとに true/false で判定させ、その判定と矛盾する番号はサーバーで捨てる。
const CHECKLIST = {
  oral_problem: 1,
  dehydration_or_diuretic_or_heat_sweat: 2,
  gi_symptom: 3,
  respiratory_or_heart_failure: 4,
  walks_with_fall_risk: 5,
  dysphagia_or_choking: 6,
  peg_or_tube_feeding: 7,
  urinary_catheter: 8,
  nppv_ippv_bipap_written: 9,
  sputum_suction: 10,
  room_temperature_or_heat_cold_risk: 11
};
export const BEDROCK_TOOL_CONFIG = {
  tools: [
    {
      toolSpec: {
        name: BEDROCK_TOOL_NAME,
        description: 'まずカルテの事実を項目ごとに判定し、その判定に基づいて居宅療養管理指導の注意事項プリセット番号を返す',
        inputSchema: {
          json: {
            type: 'object',
            properties: {
              ...Object.fromEntries(Object.keys(CHECKLIST).map((k) => [k, { type: 'boolean' }])),
              bedridden: { type: 'boolean', description: '寝たきり・全介助・自力で移動しない' },
              water_restriction: { type: 'boolean', description: '水分制限・飲水制限の記載がある' },
              preset_ids: {
                type: 'array',
                items: { type: 'integer', enum: PRESET_IDS },
                maxItems: 2,
                description: '該当するプリセット番号(重要な順、最大2つ)'
              },
              reason: { type: 'string', description: '選択理由(1文)' }
            },
            required: [...Object.keys(CHECKLIST), 'bedridden', 'water_restriction', 'preset_ids', 'reason']
          }
        }
      }
    }
  ],
  toolChoice: { tool: { name: BEDROCK_TOOL_NAME } }
};

// チェックリストの判定と矛盾する番号を捨てる(判定が欠けている項目は捨てない)
export function applyChecklist(input) {
  const ids = Array.isArray(input?.preset_ids) ? input.preset_ids : [];
  return ids.filter((id) => {
    const key = Object.keys(CHECKLIST).find((k) => CHECKLIST[k] === Number(id));
    if (key && input[key] === false) return false;
    if (Number(id) === 5 && input.bedridden === true) return false;
    if (Number(id) === 2 && input.water_restriction === true) return false;
    return true;
  });
}

// AIサービスがHTTPエラーを返した(ステータスのみ保持し、詳細は持たない)
class UpstreamError extends Error {
  constructor(status) {
    super('upstream error');
    this.name = 'UpstreamError';
    this.status = status;
  }
}
// AIの応答が期待した形でない
class ParseError extends Error {
  constructor() {
    super('unparseable response');
    this.name = 'ParseError';
  }
}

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

  // スタブモード: AIを呼ばず固定文を返す(プロンプト確定前のE2Eテスト用)
  if (process.env.STUB_MODE === '1') {
    return res.status(200).json({
      preset: 'stub',
      summary:
        '【テスト出力】これはスタブモードの固定文です。AIサービスは呼ばれていません。' +
        `カルテ本文(${karte.length}字)は正常に受信されました。`
    });
  }

  const provider = (process.env.LLM_PROVIDER || 'azure').toLowerCase();
  if (provider !== 'azure' && provider !== 'bedrock') {
    return res.status(500).json({ error: 'サーバー設定が不完全です(LLM_PROVIDERが不正)' });
  }
  if (provider === 'azure') {
    const { AZURE_ENDPOINT, AZURE_API_KEY, AZURE_DEPLOYMENT } = process.env;
    if (!AZURE_ENDPOINT || !AZURE_API_KEY || !AZURE_DEPLOYMENT) {
      return res.status(500).json({ error: 'サーバー設定が不完全です(Azure環境変数が未設定)' });
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const selectPresets = provider === 'bedrock' ? selectPresetsBedrock : selectPresetsAzure;
    const parsed = await selectPresets(karte, controller.signal);
    return res.status(200).json(buildResult(parsed, karte));
  } catch (e) {
    if (controller.signal.aborted || e?.name === 'AbortError') {
      return res.status(504).json({ error: 'AIサービスの応答がタイムアウトしました' });
    }
    if (e instanceof UpstreamError) {
      // エラー詳細はクライアントに返さない(ステータスのみ)
      return res.status(502).json({ error: `AIサービスでエラーが発生しました (HTTP ${e.status})` });
    }
    if (e instanceof ParseError) {
      return res.status(502).json({ error: 'AIの応答を解釈できませんでした' });
    }
    return res.status(502).json({ error: 'AIサービスに接続できませんでした' });
  } finally {
    clearTimeout(timer);
  }
}

// [番号, カルテ本文を見て「残してよい」なら true を返す関数]
const KEYWORD_GUARDS = [
  [9, (k) => /NPPV|IPPV|BiPAP/i.test(k)], // 人工呼吸器は明記があるときだけ
  [2, (k) => !/水分制限|飲水制限/.test(k)], // 水分制限中に水分補給を勧めない
  [5, (k) => !/寝たきり(?!では)|全介助|ベッド上の生活|自力での移動なし|起き上がれない/.test(k)], // 寝たきりに転倒を出さない
  [7, (k) => /胃瘻|PEG|経管|胃管/i.test(k)], // 機器・処置のプリセットは記載があるときだけ
  [8, (k) => /カテーテル|バルーン|導尿/.test(k)],
  [10, (k) => /吸引|吸痰|サクション/.test(k)]
];

// 番号→定型文の組み立て(文面が一字一句そのままであることをコードで保証)
export function buildResult(parsed, karte) {
  let ids = Array.isArray(parsed?.preset_ids) ? parsed.preset_ids : [];
  ids = [...new Set(ids.map(Number))].filter((id) => PRESETS[id]);
  // キーワードによる二重ガード(プロンプトの禁止ルールをコードでも担保する。docs/presets.md 禁止ルール)
  for (const [id, keep] of KEYWORD_GUARDS) {
    if (!keep(karte)) ids = ids.filter((x) => x !== id);
  }
  ids = ids.slice(0, 2); // 最大2つ
  // 空なら既定プリセットにフォールバック(fallback: true で応答に明示。拡張側は無視してよい)
  const fallback = ids.length === 0;
  if (fallback) ids = [DEFAULT_PRESET_ID];

  return {
    summary: ids.map((id) => PRESETS[id]).join('\n'),
    preset: ids.join(','),
    ...(fallback ? { fallback: true } : {})
  };
}

// ─── Azure OpenAI ──────────────────────────────────────────────
async function selectPresetsAzure(karte, signal) {
  const { AZURE_ENDPOINT, AZURE_API_KEY, AZURE_DEPLOYMENT } = process.env;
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
        { role: 'system', content: AZURE_SYSTEM_PROMPT },
        { role: 'user', content: karte }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2
    }),
    signal
  });

  if (!azureRes.ok) throw new UpstreamError(azureRes.status);

  const data = await azureRes.json();
  const content = data?.choices?.[0]?.message?.content;
  try {
    return JSON.parse(content);
  } catch {
    throw new ParseError();
  }
}

// ─── Amazon Bedrock(Converse API + ツール呼び出しで出力を縛る) ─────
// 認証: AWS_ROLE_ARN があれば Vercel OIDC でそのロールを引き受ける(本番)。
// なければ AWS SDK の既定の資格情報チェーン(ローカルの精度実測など)。
let bedrockClient;
function getBedrockClient() {
  if (!bedrockClient) {
    const roleArn = process.env.AWS_ROLE_ARN;
    bedrockClient = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || 'ap-northeast-1',
      ...(roleArn ? { credentials: awsCredentialsProvider({ roleArn }) } : {})
    });
  }
  return bedrockClient;
}

async function selectPresetsBedrock(karte, signal) {
  const command = new ConverseCommand({
    modelId: process.env.BEDROCK_MODEL_ID || 'jp.amazon.nova-2-lite-v1:0',
    system: [{ text: BEDROCK_SYSTEM_PROMPT }],
    messages: [{ role: 'user', content: [{ text: karte }] }],
    toolConfig: BEDROCK_TOOL_CONFIG,
    inferenceConfig: { maxTokens: 512, temperature: 0.2 } // チェックリスト込みで約200〜300トークン
  });

  let out;
  try {
    out = await getBedrockClient().send(command, { abortSignal: signal });
  } catch (e) {
    if (signal.aborted || e?.name === 'AbortError') throw e;
    // SDKのエラーメッセージには入力が混ざりうるため、ステータスだけを持ち出す
    const status = e?.$metadata?.httpStatusCode;
    if (status) throw new UpstreamError(status);
    throw new Error('bedrock connection failed');
  }

  // 指定ツールの呼び出しだけを採用する(打ち切り・ツール名違い・形の崩れは解釈不能扱い)
  if (out?.stopReason !== 'tool_use') throw new ParseError();
  const toolUse = out?.output?.message?.content?.find((b) => b.toolUse)?.toolUse;
  if (toolUse?.name !== BEDROCK_TOOL_NAME || typeof toolUse.input !== 'object' || toolUse.input === null) {
    throw new ParseError();
  }
  return { preset_ids: applyChecklist(toolUse.input) };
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
