import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 10000);
const ROOT = process.cwd();
const SHARE_KEY = process.env.SHARE_KEY || 'SFD-YZFM5K';
const API_KEY = process.env.DEEPSEEK_API_KEY || '';
const API_BASE = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

const FUELS = {
  F1: { name: 'VLSFO', price: 854, growth: 1.022 },
  F2: { name: 'MGO', price: 1220, growth: 1.024 },
  F3: { name: 'HFO/HSFO', price: 732, growth: 1.017 },
  F4: { name: '灰色甲醇', price: 470, growth: 1.022 },
  F5: { name: '电质甲醇', price: 1000, growth: 0.968 },
  F6: { name: '生物质甲醇', price: 750, growth: 1.006 },
  F7: { name: '灰色 LNG', price: 543, growth: 1.025 },
  F8: { name: '电质 LNG', price: 1500, growth: 0.955 },
  F9: { name: '生物质 LNG', price: 1000, growth: 1.012 },
  F10: { name: '灰色氨', price: 620, growth: 1.014 },
  F11: { name: '蓝氨', price: 780, growth: 1.012 },
  F12: { name: '绿氨', price: 1050, growth: 0.975 },
  F13: { name: '生物柴油 B30', price: 1180, growth: 1.011 },
  F14: { name: 'LPG', price: 650, growth: 1.014 },
  F15: { name: '灰色氢', price: 4200, growth: 0.989 },
  F16: { name: '绿色氢', price: 6800, growth: 0.956 },
};
const ROLES = [
  { id: 'ship', name: '船舶专家', bias: -0.06 },
  { id: 'port', name: '港口专家', bias: 0.04 },
  { id: 'market', name: '市场专家', bias: 0.10 },
];

const runs = new Map();
const liveHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function sendHtml(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(liveHtml);
}
function clamp(n, min, max) { return Math.min(max, Math.max(min, Number(n) || min)); }
function series(start, growth, n, bias) {
  return Array.from({ length: n }, (_, i) => {
    const base = start * Math.pow(growth, i / Math.max(1, n - 1));
    const wave = Math.sin(i * 0.9) * 0.008;
    return Math.round(base * (1 + bias) * (1 + wave) * 10) / 10;
  });
}
function parseJson(text) {
  const raw = String(text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('NO_JSON');
  return JSON.parse(raw.slice(start, end + 1));
}
function validAnnual(value, n) {
  return value && ['bear', 'base', 'bull'].every((k) => Array.isArray(value[k]) && value[k].length === n && value[k].every((v) => Number.isFinite(Number(v))));
}
function buildExperts(config) {
  const n = config.endYear - config.startYear + 1;
  const experts = [];
  const years = Array.from({ length: n }, (_, i) => config.startYear + i);
  const fuelIds = config.fuelIds?.length ? config.fuelIds : [config.fuelId || 'F1'];
  for (const fuelId of fuelIds) {
    const fuel = FUELS[fuelId] || FUELS.F1;
    for (const role of ROLES) {
      const fuelBase = series(fuel.price, fuel.growth, n, role.bias);
      const expert = {
        branch: 'fuel',
        role: role.id,
        fuelId,
        fuel,
        label: `${fuel.name} 价格 · ${role.name}`,
        kind: 'fuel',
        ref: {
          base: fuelBase,
          bear: fuelBase.map((v) => Math.round(v * 0.80 * 10) / 10),
          bull: fuelBase.map((v) => Math.round(v * 1.22 * 10) / 10),
        },
      };
      expert.prompt = fuelPrompt(expert, config, years);
      experts.push(expert);
    }
  }
  for (const role of ROLES) {
    const co2Base = series(95, 1.115, n, role.bias * 0.5);
    const expert = {
      branch: 'co2', role: role.id, label: `EUA 碳价 · ${role.name}`, kind: 'co2',
      ref: { base: co2Base, bear: co2Base.map((v) => Math.round(v * 0.72 * 10) / 10), bull: co2Base.map((v) => Math.round(v * 1.32 * 10) / 10) },
    };
    expert.prompt = co2Prompt(expert, config, years);
    experts.push(expert);
  }
  for (const role of ROLES) {
    const rateBase = series(1650, 1.011, n, role.id === 'market' ? 0.03 : role.id === 'ship' ? 0.01 : 0);
    const expert = {
      branch: 'container', role: role.id, label: `每 TEU 收益 · ${role.name}`, kind: 'container',
      ref: { base: rateBase, bear: rateBase.map((v) => Math.round(v * 0.86 * 10) / 10), bull: rateBase.map((v) => Math.round(v * 1.20 * 10) / 10) },
    };
    expert.prompt = containerPrompt(expert, config, years);
    experts.push(expert);
  }
  return experts;
}
function commonPrompt(expert, config, years, unit, metric) {
  return `你是航运燃料投资决策台的「${expert.label}」。
本次标的：${metric}；航线：${config.route}；预测区间：${years[0]}–${years[years.length - 1]}，共 ${years.length} 个年度锚点。
你的领域基准：
- 悲观：${JSON.stringify(expert.ref.bear)}
- 基本：${JSON.stringify(expert.ref.base)}
- 乐观：${JSON.stringify(expert.ref.bull)}
要求：
1) 输出严格的 JSON，不要 Markdown，不要任何 JSON 之外文字。
2) 年度数组必须恰好 ${years.length} 个数字，季节因子必须恰好 12 个数字。
3) 基准可在领域基准上 ±8% 调整；本轮必须至少 3 个年度偏离基准 2% 以上，不能照抄数组。
4) 写出“其他领域可能不同意”的判断。
5) 单位：${unit}。
JSON 结构：
{"branch":"${expert.branch}","role":"${expert.role}","stance":"bullish|neutral|bearish","confidence":0-100,"thesis":"一句话","drivers":["..."],"risks":["...","其他领域可能不同意"] ,"annual":{"bear":[${years.length}个数字],"base":[${years.length}个数字],"bull":[${years.length}个数字]},"seasonality":[12个数字]}`;
}
function fuelPrompt(expert, config, years) {
  const fuel = expert.fuel || FUELS[config.fuelId] || FUELS.F1;
  return commonPrompt(expert, config, years, 'USD/t', `${fuel.name} 绝对价格（$/t）`);
}
function co2Prompt(expert, config, years) {
  return commonPrompt(expert, config, years, 'EUR/t', 'EUA 碳价（€/t）');
}
function containerPrompt(expert, config, years) {
  return commonPrompt(expert, config, years, 'USD/TEU', `${config.route} 每 TEU 收益（$/TEU）`);
}

async function callModel(prompt, n) {
  if (!API_KEY) throw new Error('MISSING_DEEPSEEK_API_KEY');
  const response = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.95,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是严谨的航运燃料市场专家，只输出严格 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!response.ok) throw new Error(`MODEL_HTTP_${response.status}: ${(await response.text()).slice(0, 200)}`);
  const data = await response.json();
  const parsed = parseJson(data.choices?.[0]?.message?.content || '');
  if (!validAnnual(parsed.annual, n)) throw new Error('INVALID_ANNUAL');
  if (!Array.isArray(parsed.seasonality) || parsed.seasonality.length !== 12) throw new Error('INVALID_SEASONALITY');
  return parsed;
}

async function execute(entry, config) {
  const experts = buildExperts(config);
  const n = config.endYear - config.startYear + 1;
  const results = new Array(experts.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= experts.length) return;
      let lastError;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          results[index] = await callModel(experts[index].prompt, n);
          break;
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      if (!results[index]) {
        const ref = experts[index].ref;
        results[index] = {
          branch: experts[index].branch,
          role: experts[index].role,
          stance: 'neutral',
          confidence: 55,
          thesis: `云端模型调用失败后的基准回退：${String(lastError).slice(0, 80)}`,
          drivers: ['使用领域基准回退'],
          risks: ['其他领域可能不同意：该条为系统回退，不是模型判断'],
          annual: ref,
          seasonality: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
        };
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  entry.status = 'completed';
  entry.completedAt = Date.now();
  entry.result = {
    results: results.map((result, index) => experts[index]?.fuelId ? { ...result, fuelId: experts[index].fuelId } : result),
    experts: experts.length,
    seed: entry.seed,
    config,
  };
  entry.config = config;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/' || url.pathname === '/index.html') return sendHtml(res);
  if (url.pathname === '/health') return json(res, 200, { ok: true, model: MODEL, keyConfigured: Boolean(API_KEY) });
  if (url.pathname === '/api/ping') return json(res, 200, { ok: true, provider: 'deepseek', activeRuns: [...runs.values()].filter((x) => x.status === 'running').length });
  if (url.pathname === '/api/start') {
    const fuelIds = String(url.searchParams.get('fuelKeys') || url.searchParams.get('fuelKey') || 'F1').split(',').map((x) => x.trim()).filter((x) => FUELS[x]).slice(0, 4);
    if (!fuelIds.length) fuelIds.push('F1');
    if (!API_KEY) return json(res, 503, { error: 'MISSING_DEEPSEEK_API_KEY', message: 'Render 环境变量 DEEPSEEK_API_KEY 未配置' });
    const id = randomUUID();
    const seed = randomUUID();
    const config = {
      fuelId: fuelIds[0], fuelIds,
      route: url.searchParams.get('route') || '上海–鹿特丹',
      startYear: clamp(url.searchParams.get('startYear') || 2027, 2020, 2050),
      endYear: clamp(url.searchParams.get('endYear') || 2036, 2020, 2050),
    };
    if (config.endYear < config.startYear) config.endYear = config.startYear;
    const entry = { id, seed, status: 'running', startedAt: Date.now(), result: null, config };
    runs.set(id, entry);
    execute(entry, config).catch((error) => { entry.status = 'failed'; entry.error = String(error); entry.completedAt = Date.now(); });
    return json(res, 200, { id, seed, experts: fuelIds.length * 3 + 6, status: 'running', config });
  }
  if (url.pathname === '/api/status') {
    const id = url.searchParams.get('id') || '';
    const entry = runs.get(id);
    if (!entry) return json(res, 404, { status: 'unknown', error: 'RUN_NOT_FOUND' });
    return json(res, 200, { status: entry.status, id: entry.id, seed: entry.seed, elapsedMs: (entry.completedAt || Date.now()) - entry.startedAt, result: entry.result, error: entry.error, config: entry.config });
  }
  return json(res, 404, { error: 'NOT_FOUND' });
});

server.listen(PORT, '0.0.0.0', () => console.log(`shipping fuel live on :${PORT} model=${MODEL}`));
