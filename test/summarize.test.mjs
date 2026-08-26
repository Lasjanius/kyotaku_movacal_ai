// api/summarize.js のユニットテスト(Azureはfetchをモック)。実行: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.EXTENSION_TOKEN = 'testtoken';
process.env.AZURE_ENDPOINT = 'https://example.invalid';
process.env.AZURE_API_KEY = 'dummy';
process.env.AZURE_DEPLOYMENT = 'dummy';
delete process.env.STUB_MODE;

const { default: handler } = await import('../api/summarize.js');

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
function mockAzure(content) {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
}

test('preset_ids が空なら既定プリセット #2 を返す', async () => {
  mockAzure(JSON.stringify({ preset_ids: [], reason: '該当プリセットなし' }));
  const res = makeRes();
  await handler(makeReq('訪問。バイタル安定。変わりなし。薬継続。'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '水分補給をこまめに行なってください');
  assert.equal(res.body.preset, '2');
  assert.equal(res.body.fallback, true);
});

test('#9 が NPPV 記載なしで除外され、残りが空なら既定 #2 を返す', async () => {
  mockAzure(JSON.stringify({ preset_ids: [9], reason: '人工呼吸器' }));
  const res = makeRes();
  await handler(makeReq('#1 COPD\nO: SpO2 95%。在宅酸素1L。'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '水分補給をこまめに行なってください');
  assert.equal(res.body.fallback, true);
});

test('通常の選択はそのまま返し、fallback は付かない', async () => {
  mockAzure(JSON.stringify({ preset_ids: [6, 1], reason: '嚥下機能低下' }));
  const res = makeRes();
  await handler(makeReq('S: 食事中にむせる。O: 嚥下機能低下。'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.summary, '誤嚥に注意してください\n口腔ケアをご検討ください');
  assert.equal(res.body.preset, '6,1');
  assert.equal(res.body.fallback, undefined);
});
