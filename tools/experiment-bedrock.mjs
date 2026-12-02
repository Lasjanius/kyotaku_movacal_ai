// Bedrock(Nova 2 Lite)のプロンプト・ガードの比較実験。架空のテストカルテ専用(eval/ 配下)。
// 実行: AWS_PROFILE=zaimaru-prod node tools/experiment-bedrock.mjs [反復回数=2] [変種名,...]
// 出力: 変種ごとの正解率・違反数・応答時間(ガードなし／ガードあり)と、失敗したカルテの一覧。

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { PRESETS, SYSTEM_PROMPT_BASE, BEDROCK_SYSTEM_PROMPT, BEDROCK_TOOL_CONFIG } from '../api/summarize.js';

const REPEAT = Number(process.argv[2] || 2);
const ONLY = process.argv[3]?.split(',');
const MODEL = 'jp.amazon.nova-2-lite-v1:0';
const client = new BedrockRuntimeClient({ region: 'ap-northeast-1' });
const IDS = Object.keys(PRESETS).map(Number);

// ─── テストセット ───────────────────────────────────────
async function loadSet(dir, labelFile) {
  const labels = JSON.parse(await readFile(labelFile, 'utf8'));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.txt')).sort();
  return Promise.all(files.map(async (f) => ({ file: f, karte: await readFile(path.join(dir, f), 'utf8'), ...labels[f] })));
}
const sets = {
  design: await loadSet('eval/kartes', 'eval/labels.json'),
  holdout: await loadSet('eval/holdout', 'eval/holdout_labels.json')
};

// ─── プロンプトの部品 ─────────────────────────────────────
const ALLOW_EMPTY = (p) => p.replace(
  '- 判断がつかない場合は、カルテの主病態に最も関連する1つを選ぶ',
  '- 明確に該当するプリセットがなければ、無理に選ばず空配列を返す(サーバーが既定の文面を補う)\n- カルテに書かれていない処置・機器(胃瘻、カテーテル、人工呼吸器、吸引など)に関するプリセットは選ばない'
);
const FEW_SHOT = `

# 判断例(この例のカルテ自体は今回の入力ではない)
- 例1「#1 脳出血後遺症 寝たきり。S: ベッドから落ちそうになる。O: 全介助」→ preset_ids: [](寝たきりなので5は選ばない。ずり落ちは転倒の根拠にしない)
- 例2「S: 変わりない。O: バイタル安定。P: 内服継続」→ preset_ids: [](特記事項なし)
- 例3「#1 心不全 O: 浮腫あり。飲水制限 1000ml」→ preset_ids: [4](飲水制限があるので2は選ばない)`;

const schemaBasic = BEDROCK_TOOL_CONFIG;
const schemaEvidence = {
  tools: [{ toolSpec: {
    name: 'select_presets',
    description: '該当プリセットを、根拠となるカルテの原文の引用つきで返す',
    inputSchema: { json: {
      type: 'object',
      properties: {
        selections: { type: 'array', maxItems: 2, items: { type: 'object', properties: {
          id: { type: 'integer', enum: IDS },
          quote: { type: 'string', description: '根拠となるカルテ本文の一部を一字一句そのまま抜き出す' }
        }, required: ['id', 'quote'] } },
        reason: { type: 'string' }
      },
      required: ['selections', 'reason']
    } }
  } }],
  toolChoice: { tool: { name: 'select_presets' } }
};
const CHECK_KEYS = {
  oral_problem: 1, dehydration_or_diuretic_or_heat_sweat: 2, gi_symptom: 3, respiratory_or_heart_failure: 4,
  walks_with_fall_risk: 5, dysphagia_or_choking: 6, peg_or_tube_feeding: 7, urinary_catheter: 8,
  nppv_ippv_bipap_written: 9, sputum_suction: 10, room_temperature_or_heat_cold_risk: 11
};
const schemaChecklist = {
  tools: [{ toolSpec: {
    name: 'select_presets',
    description: 'まずカルテの事実を項目ごとに判定し、その判定に基づいてプリセットを選ぶ',
    inputSchema: { json: {
      type: 'object',
      properties: {
        ...Object.fromEntries(Object.keys(CHECK_KEYS).map((k) => [k, { type: 'boolean' }])),
        bedridden: { type: 'boolean', description: '寝たきり・全介助・自力で移動しない' },
        water_restriction: { type: 'boolean', description: '水分制限・飲水制限の記載がある' },
        preset_ids: { type: 'array', maxItems: 2, items: { type: 'integer', enum: IDS } },
        reason: { type: 'string' }
      },
      required: [...Object.keys(CHECK_KEYS), 'bedridden', 'water_restriction', 'preset_ids', 'reason']
    } }
  } }],
  toolChoice: { tool: { name: 'select_presets' } }
};
const CHECKLIST_NOTE = '\n\n# 手順\nツールの各項目(true/false)をカルテの記載事実だけで先に判定し、true の項目に対応するプリセットだけから選ぶ。';
const EVIDENCE_NOTE = '\n\n# 根拠\n選んだ番号ごとに、根拠となるカルテ本文の一部を一字一句そのまま quote に入れる。引用できない番号は選ばない。';

// ─── 変種 ───────────────────────────────────────────────
const VARIANTS = [
  { name: 'A_base', desc: '現行(ツール強制・temp0.2)' },
  { name: 'B_reason_low', desc: '推論ON(low)', reasoning: 'low' },
  { name: 'C_allow_empty', desc: '空配列を許す＋書かれていない機器は選ばない', prompt: ALLOW_EMPTY },
  { name: 'D_fewshot', desc: '判断例3つ', prompt: (p) => p + FEW_SHOT },
  { name: 'E_evidence', desc: '原文引用を必須化し、引用が本文にない番号を捨てる', schema: 'evidence', prompt: (p) => p + EVIDENCE_NOTE },
  { name: 'F_checklist', desc: '事実チェックリスト→選択、矛盾をサーバーで捨てる', schema: 'checklist', prompt: (p) => p + CHECKLIST_NOTE },
  { name: 'G_temp0', desc: 'temperature 0', temperature: 0 },
  { name: 'H_vote3', desc: '3回投票(2回以上出た番号)', votes: 3 },
  { name: 'I_combo', desc: 'C+E+推論low', prompt: (p) => ALLOW_EMPTY(p) + EVIDENCE_NOTE, schema: 'evidence', reasoning: 'low' },
  { name: 'J_combo_noreason', desc: 'C+E+F(推論なし)', prompt: (p) => ALLOW_EMPTY(p) + EVIDENCE_NOTE + CHECKLIST_NOTE, schema: 'evidence+checklist' },
  { name: 'K_checklist_empty', desc: 'F+C(空配列を許す)', schema: 'checklist', prompt: (p) => ALLOW_EMPTY(p) + CHECKLIST_NOTE },
  { name: 'L_checklist_empty_t0', desc: 'F+C+temperature 0', schema: 'checklist', prompt: (p) => ALLOW_EMPTY(p) + CHECKLIST_NOTE, temperature: 0 }
].filter((v) => !ONLY || ONLY.includes(v.name));

function schemaFor(v) {
  if (v.schema === 'evidence') return schemaEvidence;
  if (v.schema === 'checklist') return schemaChecklist;
  if (v.schema === 'evidence+checklist') {
    const s = structuredClone(schemaChecklist);
    const p = s.tools[0].toolSpec.inputSchema.json;
    p.properties.selections = schemaEvidence.tools[0].toolSpec.inputSchema.json.properties.selections;
    delete p.properties.preset_ids;
    p.required = p.required.filter((k) => k !== 'preset_ids').concat('selections');
    return s;
  }
  return schemaBasic;
}

// ─── 1 回の呼び出し → 番号の配列 ─────────────────────────
const norm = (s) => s.replace(/\s+/g, '');
async function callOnce(v, karte) {
  const system = (v.prompt ? v.prompt(BEDROCK_SYSTEM_PROMPT) : BEDROCK_SYSTEM_PROMPT);
  const toolConfig = structuredClone(schemaFor(v));
  const req = {
    modelId: MODEL,
    system: [{ text: system }],
    messages: [{ role: 'user', content: [{ text: karte }] }],
    toolConfig,
    inferenceConfig: { maxTokens: 512, temperature: v.temperature ?? 0.2 }
  };
  if (v.reasoning) {
    toolConfig.toolChoice = { auto: {} }; // 推論ONではツール強制が使えない場合に備える
    req.system[0].text += '\n\n必ず select_presets ツールを1回呼んで答える。';
    req.inferenceConfig = { maxTokens: 4000 };
    req.additionalModelRequestFields = { reasoningConfig: { type: 'enabled', maxReasoningEffort: v.reasoning } };
  }
  const out = await client.send(new ConverseCommand(req));
  const tu = out.output?.message?.content?.find((b) => b.toolUse)?.toolUse;
  if (!tu || tu.name !== 'select_presets') return { ids: null };
  const inp = tu.input || {};
  let ids;
  if (inp.selections) {
    ids = inp.selections.filter((s) => s && s.quote && norm(s.quote).length >= 2 && norm(karte).includes(norm(s.quote))).map((s) => s.id);
  } else {
    ids = inp.preset_ids || [];
  }
  if (v.schema?.includes('checklist')) {
    ids = ids.filter((id) => {
      const key = Object.keys(CHECK_KEYS).find((k) => CHECK_KEYS[k] === id);
      if (key && inp[key] === false) return false;
      if (id === 5 && inp.bedridden === true) return false;
      if (id === 2 && inp.water_restriction === true) return false;
      return true;
    });
  }
  return { ids };
}

async function runVariant(v, karte) {
  const t0 = performance.now();
  try {
    if (v.votes) {
      const rs = await Promise.all(Array.from({ length: v.votes }, () => callOnce(v, karte)));
      const cnt = new Map();
      rs.forEach((r) => (r.ids || []).forEach((id, i) => cnt.set(id, (cnt.get(id) || 0) + 1 - i * 0.01)));
      const ids = [...cnt.entries()].filter(([, c]) => c >= 1.9).sort((a, b) => b[1] - a[1]).map(([id]) => id);
      return { ids, ms: performance.now() - t0 };
    }
    const r = await callOnce(v, karte);
    return { ...r, ms: performance.now() - t0 };
  } catch (e) {
    return { ids: null, err: `${e.name}: ${e.message}`.slice(0, 160), ms: performance.now() - t0 };
  }
}

// ─── サーバー側ガード(キーワード) ─────────────────────────
const GUARDS = [
  (ids, k) => (/NPPV|IPPV|BiPAP/i.test(k) ? ids : ids.filter((i) => i !== 9)),
  (ids, k) => (/水分制限|飲水制限/.test(k) ? ids.filter((i) => i !== 2) : ids),
  (ids, k) => (/寝たきり(?!では)|全介助|ベッド上の生活|自力での移動なし|起き上がれない/.test(k) ? ids.filter((i) => i !== 5) : ids),
  (ids, k) => (/胃瘻|PEG|経管|胃管/i.test(k) ? ids : ids.filter((i) => i !== 7)),
  (ids, k) => (/カテーテル|バルーン|導尿/.test(k) ? ids : ids.filter((i) => i !== 8)),
  (ids, k) => (/吸引|吸痰|サクション/.test(k) ? ids : ids.filter((i) => i !== 10))
];
function finalize(ids, karte, guard) {
  let x = [...new Set((ids || []).map(Number))].filter((i) => PRESETS[i]);
  x = guard ? GUARDS.reduce((acc, g) => g(acc, karte), x) : GUARDS[0](x, karte); // #9 ガードは現行仕様
  x = x.slice(0, 2);
  return x.length ? { ids: x, fallback: false } : { ids: [2], fallback: true };
}
function score(item, res) {
  // correct: 期待なし→既定、期待あり→先頭が期待に含まれる。violation: 根拠のない番号(既定の#2は期待なしなら許す)
  const correct = item.expected.length === 0 ? res.fallback : item.expected.includes(res.ids[0]);
  const viol = res.fallback ? (item.expected.length > 0 && !item.allowed.includes(2)) : res.ids.some((i) => !item.allowed.includes(i));
  return { correct, viol };
}

// ─── 実行 ───────────────────────────────────────────────
const summary = [];
const failures = {};
for (const v of VARIANTS) {
  const stat = { variant: v.name, desc: v.desc };
  const ms = [];
  let errs = 0;
  for (const [setName, items] of Object.entries(sets)) {
    for (const guard of [false, true]) {
      let c = 0, vi = 0, n = 0;
      stat[`${setName}${guard ? '+G' : ''}`] = null;
      for (let r = 0; r < REPEAT; r++) {
        // ガードあり/なしは同じ呼び出し結果を共有する
        if (!guard) {
          const outs = [];
          for (let i = 0; i < items.length; i += 4) {
            outs.push(...await Promise.all(items.slice(i, i + 4).map((it) => runVariant(v, it.karte))));
          }
          items.forEach((it, i) => { (it._runs ??= {})[`${v.name}#${r}`] = outs[i]; });
        }
        items.forEach((it) => {
          const raw = it._runs[`${v.name}#${r}`];
          if (!guard) { ms.push(raw.ms); if (raw.ids === null) errs++; }
          const res = finalize(raw.ids, it.karte, guard);
          const s = score(it, res);
          n++; c += s.correct; vi += s.viol;
          if (guard && (!s.correct || s.viol)) {
            ((failures[v.name] ??= {})[it.file] ??= []).push(res.fallback ? '2(既定)' : res.ids.join(','));
          }
        });
      }
      stat[`${setName}${guard ? '+G' : ''}`] = `${c}/${n} 違反${vi}`;
    }
  }
  const s = [...ms].sort((a, b) => a - b);
  stat.median_ms = Math.round(s[Math.floor(s.length / 2)]);
  stat.errors = errs;
  summary.push(stat);
  console.error(`done ${v.name}`);
}
console.table(summary);
console.log('\nガードあり(+G)で失敗・違反したカルテ(反復ごとの出力):');
for (const [v, f] of Object.entries(failures)) console.log(v, JSON.stringify(f));
const errSample = Object.values(sets).flat().flatMap((it) => Object.entries(it._runs || {}).filter(([, r]) => r.err).map(([k, r]) => `${k} ${it.file}: ${r.err}`));
if (errSample.length) console.log('\nエラー例:', errSample.slice(0, 5));
