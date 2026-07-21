// Technical indicators — pure, DOM-free functions over a closes[] array.
// Every function returns an array (or object of arrays) ALIGNED to the input:
// out[i] corresponds to closes[i], with leading `null` until enough bars exist
// to compute an honest value (no fabricated warm-up numbers — the same rule the
// candle SMA overlay already follows). candles.js imports these for its price
// overlays and the RSI/MACD subgraph; indicators.js never touches the DOM.
//
// Named single-declaration exports only — the share bundler requires it.

// Simple moving average. First value at index n-1 (needs n closes).
export function sma(closes, n) {
  const out = new Array(closes.length).fill(null);
  if (!(n > 0)) return out;
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= n) sum -= closes[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

// Exponential moving average, seeded with the SMA of the first n closes so the
// series carries no invented values before index n-1.
export function ema(closes, n) {
  const out = new Array(closes.length).fill(null);
  if (!(n > 0) || closes.length < n) return out;
  const mult = 2 / (n + 1);
  let seed = 0;
  for (let i = 0; i < n; i++) seed += closes[i];
  let prev = seed / n;
  out[n - 1] = prev;
  for (let i = n; i < closes.length; i++) {
    prev = closes[i] * mult + prev * (1 - mult);
    out[i] = prev;
  }
  return out;
}

// Wilder's RSI. First value at index n (needs n price changes). 0–100.
export function rsi(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n || !(n > 0)) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const ch = closes[i] - closes[i - 1];
    if (ch >= 0) gain += ch; else loss -= ch;
  }
  let avgGain = gain / n, avgLoss = loss / n;
  out[n] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = n + 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    const g = ch > 0 ? ch : 0, l = ch < 0 ? -ch : 0;
    avgGain = (avgGain * (n - 1) + g) / n;
    avgLoss = (avgLoss * (n - 1) + l) / n;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

// MACD → { macd, signal, hist }, all aligned to closes with leading nulls.
// macd = EMA(fast) − EMA(slow); signal = EMA(signalN) of the macd line's
// contiguous tail; hist = macd − signal.
export function macd(closes, fast = 12, slow = 26, signalN = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const macdLine = closes.map((_, i) =>
    emaFast[i] != null && emaSlow[i] != null ? emaFast[i] - emaSlow[i] : null);
  const signal = new Array(closes.length).fill(null);
  const firstIdx = macdLine.findIndex((v) => v != null);
  if (firstIdx !== -1) {
    const tail = macdLine.slice(firstIdx).map((v) => v == null ? 0 : v);
    const sig = ema(tail, signalN);
    for (let i = 0; i < sig.length; i++) if (sig[i] != null) signal[firstIdx + i] = sig[i];
  }
  const hist = closes.map((_, i) =>
    macdLine[i] != null && signal[i] != null ? macdLine[i] - signal[i] : null);
  return { macd: macdLine, signal, hist };
}

// Bollinger bands → { mid, upper, lower }. mid = SMA(n); band = ±k·σ using the
// population standard deviation over the same n-bar window. Leading nulls match
// the SMA warm-up.
export function bollinger(closes, n = 20, k = 2) {
  const mid = sma(closes, n);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (mid[i] == null) continue;
    let sq = 0;
    for (let j = i - n + 1; j <= i; j++) { const d = closes[j] - mid[i]; sq += d * d; }
    const sd = Math.sqrt(sq / n);
    upper[i] = mid[i] + k * sd;
    lower[i] = mid[i] - k * sd;
  }
  return { mid, upper, lower };
}
