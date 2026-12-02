// api/summarize.js のユニットテスト(AIサービスはモック)。実行: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';

process.env.EXTENSION_TOKEN = 'testtoken';
process.env.AZURE_ENDPOINT = 'https://example.invalid';
process.env.AZURE_API_KEY = 'dummy';
process.env.AZURE_DEPLOYMENT = 'dummy';
process.env.AWS_REGION = 'ap-northeast-1';
delete process.env.AWS_ROLE_ARN;
delete process.env.STUB_MODE;
delete process.env.LLM_PROVIDER;

const { default: handler } = await import('../api/summarize.js');

const originalSend = BedrockRuntimeClient.prototype.send;
afterEach(() => {
  delete process.env.LLM_PROVIDER;
  BedrockRuntimeClient.prototype.send = originalSend;
});

function makeReq(karte) {
  return { method: 'POST', headers: { 'x-extension-token': 'testtoken' }, body: { karte } };
}
function makeRes() {
  return {
    headers: {}, statusCode: null, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; }
  };
}
async function call(karte) {
  const res = makeRes();
  await handler(makeReq(karte), res);
  return res;
}

// ─── Azure ─────────────────────────────────────────────
function mockAzure(content) {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
}

test('preset_ids が空なら既定プリセット #2 を返す', async () => {
  mockAzure(JSON.stringify({ preset_ids: [], reason: '該当プリセットなし' }));
  const res = await call('訪問。バイタル安定。変わりなし。薬継続。');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '水分補給をこまめに行なってください');
  assert.equal(res.body.preset, '2');
  assert.equal(res.body.fallback, true);
});

test('#9 が NPPV 記載なしで除外され、残りが空なら既定 #2 を返す', async () => {
  mockAzure(JSON.stringify({ preset_ids: [9], reason: '人工呼吸器' }));
  const res = await call('#1 COPD\nO: SpO2 95%。在宅酸素1L。');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '水分補給をこまめに行なってください');
  assert.equal(res.body.fallback, true);
});

test('通常の選択はそのまま返し、fallback は付かない', async () => {
  mockAzure(JSON.stringify({ preset_ids: [6, 1], reason: '嚥下機能低下' }));
  const res = await call('S: 食事中にむせる。O: 嚥下機能低下。');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '誤嚥に注意してください\n口腔ケアをご検討ください');
  assert.equal(res.body.preset, '6,1');
  assert.equal(res.body.fallback, undefined);
});

test('Azure の HTTP エラーはステータスだけを 502 で返す', async () => {
  globalThis.fetch = async () => new Response('secret detail', { status: 429 });
  const res = await call('S: 咳嗽あり');
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'AIサービスでエラーが発生しました (HTTP 429)');
});

// ─── Bedrock ───────────────────────────────────────────
function toolUseOutput(input, name = 'select_presets') {
  return {
    stopReason: 'tool_use',
    output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name, input } }] } }
  };
}
function mockBedrock(impl) {
  const calls = [];
  BedrockRuntimeClient.prototype.send = async function (command, options) {
    calls.push({ input: command.input, options });
    return impl(command, options);
  };
  return calls;
}

test('Bedrock: ツール呼び出しの結果から定型文を組み立てる', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  const calls = mockBedrock(() => toolUseOutput({ preset_ids: [6, 1], reason: '嚥下機能低下' }));
  const res = await call('S: 食事中にむせる。O: 嚥下機能低下。');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '誤嚥に注意してください\n口腔ケアをご検討ください');
  assert.equal(res.body.preset, '6,1');

  const { input, options } = calls[0];
  assert.equal(input.modelId, 'jp.amazon.nova-2-lite-v1:0');
  assert.deepEqual(input.toolConfig.toolChoice, { tool: { name: 'select_presets' } });
  assert.equal(input.messages[0].content[0].text, 'S: 食事中にむせる。O: 嚥下機能低下。');
  assert.ok(options.abortSignal, 'abortSignal を渡す');
});

test('Bedrock: #9 の二重ガードと既定 #2 のフォールバックが効く', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => toolUseOutput({ preset_ids: [9], reason: '人工呼吸器' }));
  const res = await call('#1 COPD\nO: SpO2 95%。在宅酸素1L。');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.preset, '2');
  assert.equal(res.body.fallback, true);
});

test('Bedrock: ツールを呼ばずに打ち切られた応答は 502(解釈不能)', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => ({
    stopReason: 'max_tokens',
    output: { message: { role: 'assistant', content: [{ text: '{"preset_ids":[6' }] } }
  }));
  const res = await call('S: むせる');
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'AIの応答を解釈できませんでした');
});

test('Bedrock: 別名のツール呼び出しは採用しない', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => toolUseOutput({ preset_ids: [6] }, 'other_tool'));
  const res = await call('S: むせる');
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'AIの応答を解釈できませんでした');
});

test('Bedrock: SDK エラーはメッセージを出さずステータスだけ返す', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => {
    const e = new Error('ThrottlingException: カルテ本文を含みうるメッセージ');
    e.name = 'ThrottlingException';
    e.$metadata = { httpStatusCode: 429 };
    throw e;
  });
  const res = await call('S: むせる');
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'AIサービスでエラーが発生しました (HTTP 429)');
  assert.doesNotMatch(JSON.stringify(res.body), /カルテ本文/);
});

test('LLM_PROVIDER が不正なら 500', async () => {
  process.env.LLM_PROVIDER = 'openai';
  const res = await call('S: むせる');
  assert.equal(res.statusCode, 500);
});

// ─── チェックリストとキーワードガード ─────────────────────
test('Bedrock: チェックリストの判定と矛盾する番号は捨てる', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => toolUseOutput({
    oral_problem: true, dysphagia_or_choking: false, bedridden: false, water_restriction: false,
    preset_ids: [6, 1], reason: 'x'
  }));
  const res = await call('S: 入れ歯が合わない。');
  assert.equal(res.body.preset, '1');
});

test('Bedrock: 寝たきり判定なら #5 を捨て、既定 #2 に落ちる', async () => {
  process.env.LLM_PROVIDER = 'bedrock';
  mockBedrock(() => toolUseOutput({ walks_with_fall_risk: true, bedridden: true, water_restriction: false, preset_ids: [5], reason: 'x' }));
  const res = await call('S: ベッドから落ちそう。');
  assert.equal(res.body.preset, '2');
  assert.equal(res.body.fallback, true);
});

test('ガード: 水分制限の記載があれば #2 を除外する', async () => {
  mockAzure(JSON.stringify({ preset_ids: [2, 4], reason: 'x' }));
  const res = await call('#1 心不全 O: 浮腫あり。飲水制限 1000ml。');
  assert.equal(res.body.preset, '4');
});

test('ガード: 寝たきりなら #5 を除外、「寝たきりではない」なら残す', async () => {
  mockAzure(JSON.stringify({ preset_ids: [5, 3], reason: 'x' }));
  assert.equal((await call('寝たきり。全介助。便秘あり。')).body.preset, '3');
  mockAzure(JSON.stringify({ preset_ids: [5, 3], reason: 'x' }));
  assert.equal((await call('寝たきりではないが、つまずく。便秘あり。')).body.preset, '5,3');
});

test('ガード: 胃瘻・経管の記載がなければ #7 を除外する', async () => {
  mockAzure(JSON.stringify({ preset_ids: [7, 6], reason: 'x' }));
  assert.equal((await call('S: むせる。')).body.preset, '6');
});
