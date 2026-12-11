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
     irregular: [文字列] イレギュラーらしい点（金額の計算はそのまま。印を付けて知らせるだけ）
     yearly   : [{y, val, items:[{val, recent}]}] 暦年ごとの1株配当（権利落ち日の年で集計、新しい順・最大 YEARLY_MAX 年）
*/
const YEARLY_MAX = 10;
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
  if (!divEvents) return { val: 0, count: 0, exMonths: [], history: [], yearly: [], irregular: [] }; // 配当イベントが無い＝無配と確定

  const all = [];
  Object.values(divEvents).forEach(ev => {
    const amount = parseFloat(ev && ev.amount);
    const ts = ev && (ev.date != null ? ev.date : null);
    if (isNaN(amount) || amount <= 0 || ts == null) return;
    all.push({ ts, date: new Date(ts * 1000).toISOString().slice(0, 10), val: amount });
  });
  all.sort((a, b) => b.ts - a.ts); // 新しい順
  if (!all.length) return { val: 0, count: 0, exMonths: [], history: [], yearly: [], irregular: [] };

  // 回数変更の判定：直近6回ぶんの間隔と、その前の間隔で回数の判断が違えば、直近を採用して印を付ける
  // （6回ぶん＝間隔5つの中央値を見るので、特別配当が1回まぎれても判断はぶれない）
  const irregular = [];
  let freq = inferFrequency(all);
  if (all.length >= 10) {
    const recent = inferFrequency(all.slice(0, 6));
    const older = inferFrequency(all.slice(6, 14));
    if (recent !== older) {
      freq = recent;
      irregular.push(`配当の回数が変わったようです（年${older}回→年${recent}回）。直近の年${recent}回で計算しています。`);
    }
  }
  const take = Math.min(freq, all.length);

  // 年間配当 = 直近 freq 回ぶんの実績合計。
  // 「直近1回 × 回数」だと、中間と期末で金額が違う日本株（例：中間40円・期末45円＝85円）が
  // 40×2＝80円になってしまうため、実際の支払い額を合計する。
  let sum = 0;
  for (let i = 0; i < take; i++) sum += all[i].val;
  const val = Math.round(sum * 10000) / 10000;

  // いつもと違う時期の配当：直近1年に、いつもの間隔の半分未満で払われた回がある
  let offIdx = -1;
  if (freq <= 4 && all.length >= 3) {
    const normal = 365 / freq;
    const yearAgo = all[0].ts - 365 * 24 * 3600;
    for (let i = 0; i < all.length - 1 && all[i].ts > yearAgo; i++) {
      const gap = (all[i].ts - all[i + 1].ts) / (24 * 3600);
      if (gap < normal * 0.5) {
        offIdx = i;
        irregular.push(`いつもと違う時期の配当があります（${all[i].date} ${all[i].val}）。特別配当の可能性があり、年間配当に含まれています。`);
        break;
      }
    }
  }
  // 金額の急な変化：直近の回が、1年前の同じ回より5割以上増えた／3割以上減った
  if (all.length > freq && offIdx !== 0) {  // 直近の回が時期違いとして印済みなら重ねて出さない
    const now = all[0].val, before = all[freq].val;
    if (before > 0 && (now >= before * 1.5 || now <= before * 0.7)) {
      irregular.push(`直近の配当が1年前の同じ回から大きく変わっています（${before}→${now}）。記念配当・特別配当や、増配・減配の可能性があります。`);
    }
  }

  // 権利確定の月（直近1年ぶんの権利落ち日が何月か）
  const exMonths = Array.from(new Set(all.slice(0, take).map(x => parseInt(x.date.slice(5, 7), 10))))
    .filter(m => m >= 1 && m <= 12)
    .sort((a, b) => a - b);

  const history = all.slice(0, HISTORY_MAX)
    .map(x => ({ date: x.date, val: Math.round(x.val * 10000) / 10000 }));

  // 過去の配当（暦年ごと）。今年から YEARLY_MAX 年さかのぼり、配当が無かった年は空で埋める
  // items は1回ごとの金額（古い順）。recent は「いまの年間配当の計算に使っている回」かどうか
  const recentTs = new Set(all.slice(0, take).map(x => x.ts));
  const byYear = {};
  all.forEach(x => {
    const y = parseInt(x.date.slice(0, 4), 10);
    (byYear[y] = byYear[y] || []).push({ val: Math.round(x.val * 10000) / 10000, recent: recentTs.has(x.ts), ts: x.ts });
  });
  const thisYear = new Date().getFullYear();
  const oldest = Math.min(...Object.keys(byYear).map(Number));
  const yearly = [];
  for (let y = thisYear; y > thisYear - YEARLY_MAX && y >= oldest; y--) {
    const items = (byYear[y] || []).sort((p, q) => p.ts - q.ts).map(({ val, recent }) => ({ val, recent }));
    const val = Math.round(items.reduce((t, i) => t + i.val, 0) * 10000) / 10000;
    yearly.push({ y, val, items });
  }

  return { val, count: freq, exMonths, history, yearly, irregular };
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
    const yearly = {};
    const irregular = {};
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
        yearly[code] = r.yearly || [];
        irregular[code] = r.irregular || [];
      } catch (e) {
        errors[code] = e.message;
      }
    }, concurrency);

    let fxRate = null;
    if (fx) {
      try { fxRate = await withRetry(() => fetchFx(), 2, deadline); } catch (e) { errors.__fx = e.message; }
    }

    return { statusCode: 200, headers, body: JSON.stringify({ dividends, exMonths, counts, history, yearly, irregular, errors, fxRate }) };
  } catch (e) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message }) };
  }
};
