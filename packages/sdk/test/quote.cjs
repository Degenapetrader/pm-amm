/**
 * Offline tests for marketState / quoteSwap / minOutput (no network, no SOL).
 * Live-chain parity (quotes vs simulateTransaction, < 0.01% on devnet markets,
 * all 6 directions) was checked when these helpers landed; this locks the
 * invariants.   node packages/sdk/test/quote.cjs   (build the SDK first)
 */
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const sdk = require("../dist/index.cjs");
let passed = 0;
// 5. market state + quotes (all 6 directions). Live-chain parity (< 0.01% vs
// simulateTransaction) is checked separately; these lock the invariants.
{
  const { marketState, quoteSwap, minOutput } = sdk;
  const Q = 2n ** 48n; // I80F48 raw scale
  const fx = (n) => BigInt(Math.round(n)) * Q;
  const bn = (n) => ({ toNumber: () => n });
  const now = 1_000_000;
  const L0 = 1e8 / Math.sqrt(86_400); // L_eff = 1e8 now (one day left)
  const R = 1e8 * sdk.phi(0); // on-curve reserves at 50%: x = y = L_eff·φ(0)
  const mk = (x, y, lastAccrualTs) => ({
    endTs: bn(now + 86_400),
    lastAccrualTs: bn(lastAccrualTs),
    lZero: fx(L0),
    reserveYes: fx(x),
    reserveNo: fx(y),
    resolved: false,
    winningSide: 0,
  });
  const fresh = mk(R, R, now);
  const st = marketState(fresh, now);
  assert.ok(Math.abs(st.price - 0.5) < 1e-9, "marketState: symmetric reserves -> 50%");
  assert.ok(Math.abs(st.x - R) < 2, "marketState: no rescale when accrued now");

  // Idle 1 day: reserves shrink by L_eff(now) / L_eff(then), price unchanged.
  const idle = marketState(mk(R, R, now - 86_400), now);
  assert.ok(
    Math.abs(idle.x - R * Math.sqrt(86_400 / (2 * 86_400))) < 2,
    "marketState: rescales idle reserves",
  );
  assert.ok(Math.abs(idle.price - 0.5) < 1e-9, "marketState: rescale keeps the price");

  const buy = quoteSwap(fresh, "usdcToYes", 10e6, now);
  assert.strictEqual(buy.fee, 200_000, "quoteSwap: 2% fee on USDC in");
  assert.ok(
    buy.out > 9.8e6 && buy.priceAfter > 0.5,
    "quoteSwap: buying YES below $1 moves the price up",
  );
  const sell = quoteSwap(fresh, "yesToUsdc", 10e6, now);
  assert.ok(
    sell.out < 5e6 && sell.fee > 0 && sell.priceAfter < 0.5,
    "quoteSwap: selling YES at ~50c, fee on output",
  );
  const yn = quoteSwap(fresh, "yesToNo", 10e6, now);
  const ny = quoteSwap(fresh, "noToYes", 10e6, now);
  assert.ok(
    yn.fee === 0 && Math.abs(yn.out - ny.out) < 2,
    "quoteSwap: YES<->NO free and symmetric at 50%",
  );
  const bNo = quoteSwap(fresh, "usdcToNo", 10e6, now);
  assert.ok(Math.abs(bNo.out - buy.out) < 2, "quoteSwap: buys symmetric at 50%");
  assert.strictEqual(minOutput({ out: 1_000_000 }), 990_000, "minOutput: 1% default");
  assert.throws(
    () => quoteSwap({ ...fresh, resolved: true, winningSide: 1 }, "usdcToYes", 1e6, now),
    "quoteSwap: refuses resolved",
  );
  assert.strictEqual(
    marketState({ ...fresh, resolved: true, winningSide: 2 }, now).winner,
    "no",
    "winningSide 2 = NO",
  );
  passed += 12;

  const vectors = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../../oracle/test_vectors.json"), "utf8"),
  );
  for (const [group, swaps] of Object.entries(vectors.swap)) {
    for (const v of swaps) {
      const label = `${group} ${v.delta_in} ${v.side_in}->${v.side_out}`;
      assert.strictEqual(v.side_in, "usdc", `${label}: estimateSwapOutput takes USDC in`);
      const gross = sdk.estimateSwapOutput(v.x, v.y, v.l_eff, v.delta_in, v.side_out);
      // I80F48 has a 2^-48 unit step. The larger error here comes from the SDK's
      // approximate normal CDF and its inversion. Allow 1e-7 in probability
      // and 1e-7 * L_eff in reserves/output, which scale linearly with L_eff.
      assert.ok(
        Math.abs(gross.output - v.output) <= 1e-7 * v.l_eff,
        `${label}: gross ${gross.output}, oracle ${v.output}`,
      );
      assert.ok(
        Math.abs(gross.priceAfter - v.price_new) <= 1e-7,
        `${label}: price ${gross.priceAfter}, oracle ${v.price_new}`,
      );
      passed += 3;
    }
  }

  // anchor/programs/pm_amm/src/instructions/swap.rs:23,30-31 defines the
  // 200 bps fee and floors it before subtraction (lines 129-133, 162-170).
  assert.strictEqual(sdk.SWAP_FEE_BPS, 200, "SDK fee matches swap.rs");
  const v = vectors.swap["at_p_0.5"].find((swap) => swap.delta_in === 100);
  const market = {
    ...fresh,
    endTs: bn(now + 1), // one second left, so L_eff = L_0
    lZero: fx(v.l_eff),
    reserveYes: BigInt(Math.round(v.x * Number(Q))),
    reserveNo: BigInt(Math.round(v.y * Number(Q))),
  };
  // 102 - floor(102 * 200 / 10_000) = 100 on the curve. Flooring 98% gives 99.
  const feeBuy = quoteSwap(market, "usdcToYes", 102, now);
  assert.strictEqual(feeBuy.fee, 2, "USDC-in: floor fee on 102");
  assert.strictEqual(feeBuy.out, Math.floor(v.output), "USDC-in: curve gets 100");

  // Reversing the oracle trade exactly would return 100 USDC. Selling only
  // floor(v.output) omits a fraction of one YES worth strictly less than one
  // USDC, so gross floors to 99. Subtracting its fee gives 98, flooring 98% gives 97.
  const feeSell = quoteSwap(
    {
      ...market,
      reserveYes: BigInt(Math.round(v.x_new * Number(Q))),
      reserveNo: BigInt(Math.round(v.y_new * Number(Q))),
    },
    "yesToUsdc",
    Math.floor(v.output),
    now,
  );
  assert.strictEqual(feeSell.fee, 1, "USDC-out: floor fee on 99");
  assert.strictEqual(feeSell.out, 98, "USDC-out: subtract fee from gross");
  passed += 5;

  for (const bps of [0, 1, 100, 10_000]) {
    const minimum = minOutput(feeBuy, bps);
    const floor = (BigInt(feeBuy.out) * BigInt(10_000 - bps)) / 10_000n;
    assert.ok(minimum <= feeBuy.out, `minOutput exceeds quote at ${bps} bps`);
    assert.strictEqual(minimum, Number(floor), `minOutput: integer floor at ${bps} bps`);
    passed += 2;
  }

  const offCenter = vectors.reserves.l_eff_1000.find((r) => r.price === 0.2);
  const accrued = {
    ...market,
    lZero: fx(offCenter.l_eff),
    reserveYes: BigInt(Math.round(offCenter.x * Number(Q))),
    reserveNo: BigInt(Math.round(offCenter.y * Number(Q))),
  };
  // accrual.rs:55: reserves scale with L_eff at constant price. With 512^2
  // seconds left at last accrual and one now, stored reserves were 512x larger.
  const stale = {
    ...accrued,
    lastAccrualTs: bn(now + 1 - 512 ** 2),
    reserveYes: accrued.reserveYes * 512n,
    reserveNo: accrued.reserveNo * 512n,
  };
  assert.ok(Math.abs(marketState(stale, now).price - offCenter.price) <= 1e-7, "idle: 20% price");
  assert.deepStrictEqual(
    quoteSwap(stale, "usdcToYes", 102, now),
    quoteSwap(accrued, "usdcToYes", 102, now),
    "idle: same quote as independently accrued reserves",
  );
  passed += 2;
}

console.log(`✓ quote tests passed — ${passed} assertions`);
