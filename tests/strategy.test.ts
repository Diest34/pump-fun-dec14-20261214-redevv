// Unit tests for the dip-reversion strategy on synthetic batches.
// Run: node --test tests/strategy.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BotState, type Batch, type Hello, type TradeEventRecord } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';

const MINT = '2h8CtBgK8owwz8oSsUtnhHYcZZhRAgbsHuZEUgKypump';
const SOL = 1_000_000_000n;

const hello: Hello = {
  type: 'hello',
  protocol: 'agent-fun/replay/v2',
  seed: '1',
  universe: {
    program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    quote: 'SOL', mayhem: 'excluded', exclude_cashback: true,
    sample: { hash: 'sha256', modulus: 16, residue: 0 },
  },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

function trade(slot: number, user: string, virtualQuoteSol: number, realSol: number, isBuy = true, solAmount = 0.2): TradeEventRecord {
  return {
    event: 'TradeEvent', slot, signature: 'sig', block_time: 1_700_000_000 + slot, chain_seq: slot,
    mint: MINT, sol_amount: String(BigInt(Math.round(solAmount * 1e9))),
    token_amount: '1000000', is_buy: isBuy, user, timestamp: '1700000000',
    virtual_sol_reserves: String(BigInt(Math.round(virtualQuoteSol * 1e9))),
    virtual_token_reserves: '1000000000000',
    real_sol_reserves: String(BigInt(Math.round(realSol * 1e9))),
    real_token_reserves: '500000000000',
    fee_recipient: MINT, fee_basis_points: '95', fee: '0', creator: MINT,
    creator_fee_basis_points: '30', creator_fee: '0', track_volume: false,
    total_unclaimed_tokens: '0', total_claimed_tokens: '0', current_sol_volume: '0',
    last_update_timestamp: '1700000000', ix_name: 'buy', mayhem_mode: false,
    cashback_fee_basis_points: '0', cashback: '0', buyback_fee_basis_points: '0',
    buyback_fee: '0', shareholders: [], quote_mint: '11111111111111111111111111111111',
    quote_amount: String(BigInt(Math.round(solAmount * 1e9))),
    virtual_quote_reserves: String(BigInt(Math.round(virtualQuoteSol * 1e9))),
    real_quote_reserves: String(BigInt(Math.round(realSol * 1e9))),
    holder_rewards_bps: '0', holder_rewards: '0', creator_fee_unclaimed: '0',
  };
}

function batch(slot: number, events: TradeEventRecord[], positions: { mint: string; token_amount: string; cost_lamports: string }[] = []): Batch {
  return {
    type: 'batch', seq: slot, slot, events, marks: [], fills: [],
    account: { cash_lamports: '10000000000', positions },
  };
}

// Price falls 40 -> 32 SOL of virtual quote (-20%) while five distinct buyers step in.
function dipBatch(): Batch {
  const users = ['BuyerA1111111111111111111111111111111111111', 'BuyerB1111111111111111111111111111111111111',
    'BuyerC1111111111111111111111111111111111111', 'BuyerD1111111111111111111111111111111111111',
    'BuyerE1111111111111111111111111111111111111'];
  return batch(100, users.map((u, i) => trade(96 + i, u, 40 - i * 2, 10)));
}

test('empty batch produces no orders', () => {
  const state = new BotState(hello);
  const b = batch(1, []);
  state.applyBatch(b);
  assert.deepEqual(createStrategy().onBatch(state, b), []);
});

test('dip with distinct buyers triggers a capped buy', () => {
  const state = new BotState(hello);
  const b = dipBatch();
  state.applyBatch(b);
  const orders = createStrategy().onBatch(state, b) ?? [];
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  if (orders[0].side === 'buy') {
    // 1% of the 10 SOL real reserve caps the 0.15 SOL first clip at 0.10 SOL.
    assert.equal(BigInt(orders[0].quote_lamports), SOL / 10n);
  }
});

test('flat liquid curve gets only a guardrail probe', () => {
  const state = new BotState(hello);
  const b = batch(50, [trade(50, 'BuyerA1111111111111111111111111111111111111', 40, 10)]);
  state.applyBatch(b);
  const orders = createStrategy().onBatch(state, b) ?? [];
  assert.equal(orders.length, 1);
  if (orders[0].side === 'buy') {
    assert.equal(BigInt(orders[0].quote_lamports), 11_000_000n);
  } else {
    assert.fail('expected a probe buy');
  }
});

test('strategy is deterministic on the same batch', () => {
  const run = () => {
    const state = new BotState(hello);
    const b = dipBatch();
    state.applyBatch(b);
    return JSON.stringify(createStrategy().onBatch(state, b), (_, v) =>
      typeof v === 'bigint' ? v.toString() : v);
  };
  assert.equal(run(), run());
});

test('default params respect the guardrail shape', () => {
  assert.ok(DEFAULT_PARAMS.probeSol >= 0.01, 'probe clears the 0.01 SOL round-trip bar');
  assert.ok(DEFAULT_PARAMS.probeTargetCoins >= 20, 'paces past 20 distinct coins');
  assert.ok(DEFAULT_PARAMS.maxExposureSol < 5, 'exposure well inside 50% drawdown on 10 SOL');
  assert.ok(DEFAULT_PARAMS.maxMain <= 5, 'within max_open_positions');
});
