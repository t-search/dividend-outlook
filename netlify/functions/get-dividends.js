/* ── 共通ユーティリティ ── */
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Netlify Functionsの実行時間上限に配慮し、締め切り時刻を過ぎたら早めに諦める
async function withRetry(fn, maxAttempts, deadline) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (Date.now() > deadline) {
      throw lastErr || new Error('deadline exceeded');
    }
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt < maxAttempts && Date.now() < deadline) {
        await sleep(Math.min(500 * attempt + Math.floor(Math.random() * 400), Math.max(0, deadline - Date.now())));
      }
    }
  }
  throw lastErr;
}

// 同時実行数を絞ってタスクを処理する（サーバー側のアクセス制限を避けるため）
async function runWithConcurrency(items, worker, concurrency) {
  let idx = 0;
  async function runNext() {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i]);
    }
  }
  const pool = [];
  const n = Math.min(concurrency, items.length);
  for (let i = 0; i < n; i++) pool.push(runNext());
  await Promise.all(pool);
}

/* ── 配当データ：Yahoo Finance の配当イベント（実績）を利用 ──
   日本株・米国株とも同じ経路を使う。日本株はコードの末尾に .T を付ける（例: 2914 → 2914.T）。
   「配当ポートフォリオ」はIRBANK（会社予想を含む年度ベース）を使っており、
   こちらは実績ベース。意図的に別の情報源にしてあるので、2つを見比べられる。

   戻り値:
     val      : 年間配当（1株あたり。日本株は円、米国株はドル）
     count    : 年間の支払回数
     exMonths : 権利落ち（＝権利確定）の月。[3, 9] のような配列
     history  : [{date, val}] 新しい順
*/
const HISTORY_MAX = 24;

function yahooSymbol(code, market) {
  const c = String(code == null ? '' : code).trim();
  if (!c) return c;
  // 日本株は .T を付ける（すでに付いていればそのまま）
  if (market !== 'us' && !/\.[A-Za-z]+$/.test(c)) return c + '.T';
  return c;
}

// 支払い間隔から年間の支払回数を推定する（毎月12・四半期4・半期2・年1）
function inferFrequency(all) {
  const sample = all.slice(0, 8); // 直近最大8回ぶんの間隔を見る
  const gaps = [];
  for (let i = 0; i < sample.length - 1; i++) {
    gaps.push((sample[i].ts - sample[i + 1].ts) / (24 * 3600));
  }
  if (!gaps.length) return 1;
  gaps.sort((a, b) => a - b);
  const medianGap = gaps[Math.floor(gaps.length / 2)];
  if (medianGap <= 45) return 12;
  if (medianGap <= 135) return 4;
  if (medianGap <= 270) return 2;
  return 1;
}

async function fetchDividend(code, market) {
  const symbol = yahooSymbol(code, market);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1mo&range=15y&events=div`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Referer': 'https://finance.yahoo.com'
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  if (!result) throw new Error('no result field in response');

  const divEvents = result.events && result.events.dividends;
  if (!divEvents) return { val: 0, count: 0, exMonths: [], history: [] }; // 配当イベントが無い＝無配と確定

  const all = [];
  Object.values(divEvents).forEach(ev => {
    const amount = parseFloat(ev && ev.amount);
    const ts = ev && (ev.date != null ? ev.date : null);
    if (isNaN(amount) || amount <= 0 || ts == null) return;
    all.push({ ts, date: new Date(ts * 1000).toISOString().slice(0, 10), val: amount });
  });
  all.sort((a, b) => b.ts - a.ts); // 新しい順
  if (!all.length) return { val: 0, count: 0, exMonths: [], history: [] };

  const freq = inferFrequency(all);
  const take = Math.min(freq, all.length);

  // 年間配当 = 直近 freq 回ぶんの実績合計。
  // 「直近1回 × 回数」だと、中間と期末で金額が違う日本株（例：中間40円・期末45円＝85円）が
  // 40×2＝80円になってしまうため、実際の支払い額を合計する。
  let sum = 0;
  for (let i = 0; i < take; i++) sum += all[i].val;
  const val = Math.round(sum * 10000) / 10000;

  // 権利確定の月（直近1年ぶんの権利落ち日が何月か）
  const exMonths = Array.from(new Set(all.slice(0, take).map(x => parseInt(x.date.slice(5, 7), 10))))
    .filter(m => m >= 1 && m <= 12)
    .sort((a, b) => a - b);

  const history = all.slice(0, HISTORY_MAX)
    .map(x => ({ date: x.date, val: Math.round(x.val * 10000) / 10000 }));

  return { val, count: freq, exMonths, history };
}

/* ── 為替：Yahoo Finance の USDJPY=X（1ドル何円か） ── */
async function fetchFx() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/USDJPY%3DX?interval=1d&range=5d';
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Referer': 'https://finance.yahoo.com'
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const meta = data && data.chart && data.chart.result && data.chart.result[0] && data.chart.result[0].meta;
  const v = meta && parseFloat(meta.regularMarketPrice);
  if (!v || isNaN(v)) throw new Error('no fx price');
  return Math.round(v * 100) / 100;
}

exports.handler = async function(event) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  try {
    const { codes, fx } = JSON.parse(event.body || '{}');
    const dividends = {};
    const exMonths = {};
    const counts = {};
    const history = {};
    const errors = {};
    const maxAttempts = 3;
    const concurrency = 8;
    const deadline = Date.now() + 15000; // 全体の締め切り（15秒、Netlify関数のタイムアウト対策）

    await runWithConcurrency(codes || [], async ({ code, market }) => {
      try {
        const r = await withRetry(() => fetchDividend(code, market), maxAttempts, deadline);
        dividends[code] = r.val; // 0も含めて「取得成功」（無配と確定）
        counts[code] = r.count;
        if (r.exMonths && r.exMonths.length) exMonths[code] = r.exMonths;
        if (r.history && r.history.length) history[code] = r.history;
      } catch (e) {
        errors[code] = e.message;
      }
    }, concurrency);

    let fxRate = null;
    if (fx) {
      try { fxRate = await withRetry(() => fetchFx(), 2, deadline); } catch (e) { errors.__fx = e.message; }
    }

    return { statusCode: 200, headers, body: JSON.stringify({ dividends, exMonths, counts, history, errors, fxRate }) };
  } catch (e) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message }) };
  }
};
