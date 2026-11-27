// Pump.fun replay bot: proven-runner rider. Harness speaks hello, then one
// batch per slot, then done; the bot answers each batch with one reply of
// orders. Entry: a coin whose curve already holds >=45 SOL of real reserves
// (a proven runner, not a fresh launch). Exit: +80% take-profit, 20% trail
// after +40%, -30% hard stop, or pre-graduation at 80 SOL real. Decisions
// from event data only: no clock, no randomness, no network; ties broken by
// mint sort, so two runs agree.
const CFG = { realMin: 50, tp: 0.6, trailArm: 0.4, trailPct: 0.2, sl: 0.2, pregrad: 80, sizeSol: 0.5, slip: 500, maxAgeMin: 600 };
const LAM = 1e9, TXFEE = 105000;
const S = {
  cash: 10 * LAM, pos: new Map(), exited: new Set(), done: new Set(),
  pend: new Map(), decPx: new Map(), curves: new Map(),
  nowTs: 0, maxPos: 5, maxBuyBps: 100,
};
const px = (vs, vt) => vt > 0 ? vs / vt / LAM : 0;
function cv(m) { let c = S.curves.get(m); if (!c) { c = { cTs: 0, p: 0, real: 0, ts: 0 }; S.curves.set(m, c); } return c; }
function onBatch(b) {
  const orders = [];
  for (const f of b.fills || []) {
    if (f.side === 'sell' && f.status === 'rejected') S.exited.delete(f.mint);
    S.pend.delete(f.client_id);
  }
  const held = new Set();
  for (const p of (b.account && b.account.positions) || []) {
    held.add(p.mint);
    const tok = BigInt(p.token_amount), cost = BigInt(p.cost_lamports);
    const cur = S.pos.get(p.mint);
    const ep = tok > 0n ? Number(cost) / Number(tok) / LAM : 0;
    if (cur) { cur.tok = tok; cur.cost = cost; cur.entry = ep; if (ep > cur.high) cur.high = ep; }
    else { const e = S.decPx.get(p.mint) || ep; S.pos.set(p.mint, { tok, cost, entry: e, high: Math.max(e, ep), highTs: S.nowTs }); }
  }
  for (const m of [...S.pos.keys()]) if (!held.has(m)) { S.pos.delete(m); S.exited.add(m); }
  S.cash = Number((b.account && b.account.cash_lamports) || S.cash);
  for (const mk of b.marks || []) {
    const c = cv(mk.mint);
    c.p = px(Number(mk.virtual_quote_reserves), Number(mk.virtual_token_reserves));
    c.real = Number(mk.real_quote_reserves) / LAM;
  }
  const traded = [];
  for (const e of b.events || []) {
    const c = cv(e.mint), ts = Number(e.timestamp);
    if (ts > S.nowTs) S.nowTs = ts;
    if (ts > c.ts) c.ts = ts;
    if (!c.cTs) c.cTs = ts;
    if (e.event === 'CreateEvent') { c.cTs = ts; c.p = px(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves)); }
    else if (e.event === 'TradeEvent') {
      c.p = px(Number(e.virtual_sol_reserves), Number(e.virtual_token_reserves));
      c.real = Number(e.real_sol_reserves) / LAM;
      if (!traded.includes(e.mint)) traded.push(e.mint);
    } else if (e.event === 'CompleteEvent') S.done.add(e.mint);
  }
  for (const m of [...S.pos.keys()].sort()) {
    if (S.exited.has(m)) continue;
    const p = S.pos.get(m), c = S.curves.get(m), pxx = c ? c.p : 0;
    if (!pxx || !p.entry) continue;
    if (pxx > p.high) { p.high = pxx; p.highTs = c.ts || S.nowTs; }
    const r = pxx / p.entry - 1;
    if (r >= CFG.tp || r <= -CFG.sl || (r >= CFG.trailArm && pxx <= p.high * (1 - CFG.trailPct)) ||
        (CFG.pregrad < 9999 && c.real >= CFG.pregrad)) {
      orders.push({ side: 'sell', client_id: 's' + b.seq + '-' + m.slice(0, 6), mint: m, token_amount: p.tok.toString(), max_slippage_bps: CFG.slip });
      S.exited.add(m);
    }
  }
  let free = S.cash - TXFEE * (S.pend.size + 1);
  for (const v of S.pend.values()) free -= v;
  let open = S.pos.size + S.pend.size;
  traded.sort();
  for (const m of traded) {
    if (open >= S.maxPos) break;
    if (S.pos.has(m) || S.exited.has(m) || S.done.has(m)) continue;
    const c = S.curves.get(m);
    if (!c || (S.nowTs - c.cTs) / 60 > CFG.maxAgeMin || c.real < CFG.realMin) continue;
    const size = Math.min(CFG.sizeSol * LAM, Math.floor(c.real * LAM * S.maxBuyBps / 10000));
    if (size < 10100000 || free < size + TXFEE) continue;
    const cid = 'b' + b.seq + '-' + m.slice(0, 6);
    orders.push({ side: 'buy', client_id: cid, mint: m, quote_lamports: String(size), max_slippage_bps: CFG.slip });
    S.pend.set(cid, size); S.decPx.set(m, c.p); free -= size + TXFEE; open++;
  }
  return orders.slice(0, 16);
}
async function main() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') { S.cash = Number(msg.capital.lamports); S.maxPos = msg.caps.max_open_positions; S.maxBuyBps = msg.caps.max_order_bps_of_real_reserve; }
      else if (msg.type === 'batch') process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: onBatch(msg) }) + '\n');
      else if (msg.type === 'done') process.exit(0);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
