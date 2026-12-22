/**
 * The decision: buy, sell or wait, and why, for one vault at one moment.
 *
 * Today this is a few plain rules per plan (the same ones as the paper desk). An AI model can replace
 * `rules` later by implementing `Decider`: it gets the same context and returns the same decision. Whatever
 * it returns, the agent sizes it inside the vault's limits and the vault checks them again on chain.
 *
 * Costs and order flow (shared/quant.ts) decide whether a dip or a gain is worth trading, the same way the paper
 * desk does.
 */
import { FEE_PCT, entry, exit, maxOrder, type Market } from "@lumi/shared/quant";

export type Goal = "steady" | "yield" | "swing" | "bold";

export type Context = {
  goal: Goal;
  base: string; // "USDC"
  allowed: string[]; // tokens on the vault's list, base included
  usd: Record<string, number>; // live price per token
  history: Record<string, number[]>; // recent prices, oldest first
  held: Record<string, number>; // vault balances, whole tokens
  paid: Record<string, number>; // average price the agent paid, where known
  maxBuy: number; // dollars
  dailyLeft: number; // dollars still allowed today
  maxSellShare: number; // 0..1 of a position per sale
  lastTrade: Record<string, number>; // ms timestamps per token
  now: number;
  market?: Record<string, Market>; // pool liquidity and last hour's order flow, from Jupiter
};

export type Decision =
  | { kind: "buy"; sym: string; usd: number; why: string; cost?: number }
  | { kind: "sell"; sym: string; qty: number; why: string; cost?: number }
  | { kind: "skip"; sym: string; why: string };

export type Decider = (c: Context) => Decision | null;

const STYLE: Record<Goal, { dip: number; take: number; seed: string[] }> = {
  steady: { dip: 0.25, take: 0.8, seed: ["SOL", "JitoSOL"] },
  yield: { dip: 0.25, take: 1.0, seed: ["JitoSOL", "SOL"] },
  swing: { dip: 0.18, take: 0.5, seed: ["SOL", "JUP"] },
  bold: { dip: 0.12, take: 0.35, seed: ["SOL", "USELESS", "MIHAO"] },
};

/**
 * The most one buy may be, as a share of everything in the vault: the same shares the plan's limits start from
 * (web/src/lib/profile.ts). The vault's own limits are in dollars, so on a small vault they could allow all of it.
 */
const SHARE: Record<Goal, number> = { steady: 0.05, yield: 0.08, swing: 0.1, bold: 0.1 };
/** Below this a trade is hardly worth making, so a tiny vault trades in pieces of $5. */
const SMALLEST = 5;

const COOLDOWN = 3 * 60_000;
const FEE = 0.002;

export const rules: Decider = (c) => {
  const style = STYLE[c.goal] ?? STYLE.steady;
  const cash = c.held[c.base] ?? 0;
  const others = c.allowed.filter((s) => s !== c.base && c.usd[s] > 0);
  const worth = others.reduce((t, s) => t + (c.held[s] ?? 0) * c.usd[s], cash);
  const piece = Math.max(SMALLEST, worth * (SHARE[c.goal] ?? SHARE.steady));
  const room = Math.min(c.maxBuy * 0.8, piece, c.dailyLeft, cash / (1 + FEE) - 0.01);

  // nothing held yet: a first position, so the plan has something to work with
  const holding = others.some((s) => (c.held[s] ?? 0) * c.usd[s] >= 1);
  if (!holding) {
    const sym = style.seed.find((s) => others.includes(s)) ?? others[0];
    if (!sym) return null;
    if (room < 1) return c.dailyLeft < 1 ? { kind: "skip", sym, why: "Today's buying budget is used up." } : null;
    return { kind: "buy", sym, usd: Math.min(room, maxOrder(c.market?.[sym])), why: `A first position in ${sym}, so your plan has something to work with.` };
  }

  for (const sym of others) {
    if ((c.lastTrade[sym] ?? 0) > c.now - COOLDOWN) continue;
    const h = c.history[sym] ?? [];
    if (h.length < 6) continue;
    const p = c.usd[sym];
    const recent = h.slice(-9, -1);
    const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    const move = ((p - avg) / avg) * 100;
    const held = c.held[sym] ?? 0;
    const paid = c.paid[sym];
    // the agent's record of what it paid leaves out the buy fee; count it, as the paper desk does
    const gain = paid ? ((p - paid) / paid) * 100 - FEE_PCT : 0;
    const m = c.market?.[sym];

    if (held * p >= 1 && paid) {
      const qty = held * Math.min(0.5, c.maxSellShare) * 0.999;
      const x = exit(sym, gain, qty * p, style.take, m);
      if (x.act === "sell" && qty * p >= 1) return { kind: "sell", sym, qty, why: x.why, cost: x.cost };
    }
    const want = Math.min(room, maxOrder(m));
    const e = entry(sym, move, Math.max(want, 1), style.dip, m);
    if (e.act === "skip") return { kind: "skip", sym, why: e.why };
    if (e.act === "buy") {
      if (want < 1) {
        return { kind: "skip", sym, why: c.dailyLeft < 1 ? `${sym} dipped, but today's buying budget is used up.` : `${sym} dipped, but there's no USDC left to buy with.` };
      }
      return { kind: "buy", sym, usd: want, why: e.why, cost: e.cost };
    }
  }
  return null;
};
