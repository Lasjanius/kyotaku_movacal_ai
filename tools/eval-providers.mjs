// Azure と Bedrock の出力を同じカルテで比べる精度比較スクリプト(docs/bedrock-migration-research.md §7.7)。
// カルテは「テスト患者」または匿名化したものだけを使うこと。実患者のカルテを置かない。
//
// 使い方(ユーザーが ! で実行する):
//   AWS_PROFILE=zaimaru-prod node --env-file=.env.local tools/eval-providers.mjs <カルテのフォルダ>
// フォルダ内の *.txt を 1 ファイル 1 カルテとして読む。結果は標準出力に表で出す(カルテ本文は出さない)。

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('使い方: node --env-file=.env.local tools/eval-providers.mjs <カルテのフォルダ>');
  process.exit(1);
}

process.env.EXTENSION_TOKEN = 'eval';
delete process.env.STUB_MODE;
delete process.env.AWS_ROLE_ARN; // ローカルではプロファイルの資格情報を使う
const { default: handler } = await import('../api/summarize.js');

async function run(provider, karte) {
  process.env.LLM_PROVIDER = provider;
  const res = {
    statusCode: null, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; }
  };
  const t0 = performance.now();
  await handler({ method: 'POST', headers: { 'x-extension-token': 'eval' }, body: { karte } }, res);
  const ms = Math.round(performance.now() - t0);
  const preset = res.statusCode === 200 ? res.body.preset + (res.body.fallback ? '(既定)' : '') : `ERR ${res.statusCode}`;
  return { preset, ms };
}

const files = (await readdir(dir)).filter((f) => f.endsWith('.txt')).sort();
if (files.length === 0) {
  console.error('カルテ(*.txt)が見つかりません');
  process.exit(1);
}

// 期待値(任意): <カルテのフォルダ>/../expected.json に { "ファイル名": [番号...] } があれば照合する
let expected = {};
try { expected = JSON.parse(await readFile(path.join(dir, '..', 'expected.json'), 'utf8')); } catch { /* なしでよい */ }
const head = (p) => p.split(/[,(]/)[0];
const hit = (p, exp) => (exp ? (exp.map(String).includes(head(p)) ? '○' : '×') : '-');

const rows = [];
for (const f of files) {
  const karte = await readFile(path.join(dir, f), 'utf8');
  const azure = await run('azure', karte);
  const bedrock = await run('bedrock', karte);
  // 簡易レートリミット(20回/分、Azure と Bedrock の 2 回分を数える)に当たらないよう間隔を空ける
  await new Promise((r) => setTimeout(r, 6500));
  const exp = expected[f];
  rows.push({
    file: f,
    expected: exp ? exp.join(',') : '-',
    azure_ok: hit(azure.preset, exp),
    bedrock_ok: hit(bedrock.preset, exp),
    azure: azure.preset,
    bedrock: bedrock.preset,
    same: azure.preset === bedrock.preset ? '一致' : (azure.preset.split(',')[0] === bedrock.preset.split(',')[0] ? '先頭一致' : '不一致'),
    azure_ms: azure.ms,
    bedrock_ms: bedrock.ms
  });
}
console.table(rows);

const n = rows.length;
const count = (v) => rows.filter((r) => r.same === v).length;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
console.log(`完全一致 ${count('一致')}/${n}、先頭一致 ${count('先頭一致')}/${n}、不一致 ${count('不一致')}/${n}`);
console.log(`応答時間の中央値: Azure ${median(rows.map((r) => r.azure_ms))}ms / Bedrock ${median(rows.map((r) => r.bedrock_ms))}ms`);
if (Object.keys(expected).length) {
  const ok = (k) => rows.filter((r) => r[k] === '○').length;
  console.log(`期待値との照合(1番目のプリセットが期待値のいずれかに入るか): Azure ${ok('azure_ok')}/${n}、Bedrock ${ok('bedrock_ok')}/${n}`);
}
console.log('不一致の行は、カルテを読んでどちらが正しいかを人が判定すること(禁止ルール: 寝たきりで5、NPPV等の明記なしで9)。');
