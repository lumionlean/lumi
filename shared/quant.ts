/**
 * What a trade costs, and whether the order flow agrees with it. Shared by the paper desk and the agent so both
 * decide the same way.
 *
 * Costs: Lumi's 0.2% fee on each side, what the exchanges on the route charge (measured from live quotes), plus price
 * impact. Impact assumes a constant-product pool holding half its
 * liquidity on each side: buying $x from a side worth R moves the price about x / (R + x). Real pools (concentrated
 * liquidity, several pools behind one route) are often cheaper, so this is a careful upper estimate.
 *
 * Rules:
 * - a dip is worth buying only if it is bigger than the round trip's cost, with room to spare (1.5x);
 * - no buying while sellers clearly lead the last hour;
 * - a profit is taken only once it beats the sale's own cost plus a margin; if sellers take over, a smaller
 *   profit that still beats the cost is taken early;
 * - no single order may move the price more than 0.5%.
 */

export const FEE_PCT = 0.2;
/** the dip must be this many times the round-trip cost */
export const COVER = 1.5;
/** what a sale must clear beyond its own cost, in % */
export const EDGE_PCT = 0.3;
/** the most one order may move the price, in % */
export const MAX_IMPACT_PCT = 0.5;

export type Market = {
  /** pool liquidity in USD, both sides */
  liquidity?: number;
  /** share of last hour's trades that were buys, 0..1 */
  buyShare1h?: number;
  /** what the exchanges take each way, in %: half of what buying $25 and selling it straight back would lose */
  pool?: number;
};

export type Flow = "buyers" | "even" | "sellers" | "unknown";

export function flowOf(m?: Market): Flow {
  const b = m?.buyShare1h;
  if (b === undefined || !Number.isFinite(b)) return "unknown";
  return b >= 0.55 ? "buyers" : b <= 0.45 ? "sellers" : "even";
}

/** One-way price impact of a $usd order, in %. Unknown liquidity counts as deep. */
export function impactPct(usd: number, m?: Market) {
  const side = (m?.liquidity ?? 0) / 2;
  if (!(side > 0)) return 0;
  return (usd / (side + usd)) * 100;
}

export function costs(usd: number, m?: Market) {
  const impact = impactPct(usd, m);
  const pool = Math.max(0, m?.pool ?? 0);
  const oneWay = FEE_PCT + pool + impact;
  return { impact, pool, oneWay, roundTrip: 2 * oneWay };
}

/** The biggest order that moves the price at most MAX_IMPACT_PCT. */
export function maxOrder(m?: Market) {
  const side = (m?.liquidity ?? 0) / 2;
  if (!(side > 0)) return Infinity;
  const k = MAX_IMPACT_PCT / 100;
  return (k * side) / (1 - k);
}

const p2 = (n: number) => `${n.toFixed(2)}%`;
const share = (m?: Market) => `${Math.round((m?.buyShare1h ?? 0) * 100)}% of trades were buys`;

export type Entry =
  | { act: "buy"; why: string; cost: number }
  | { act: "skip"; why: string }
  | { act: "none" };

/**
 * A dip of `move`% (negative) against the last few minutes, for an order of $usd.
 * `dip` is the plan's own trigger; the cost may raise it.
 */
export function entry(sym: string, move: number, usd: number, dip: number, m?: Market): Entry {
  if (move > -dip) return { act: "none" };
  const c = costs(usd, m);
  const need = Math.max(dip, COVER * c.roundTrip);
  if (-move < need) {
    return { act: "skip", why: `${sym} dipped ${p2(-move)}, but buying and later selling would cost about ${p2(c.roundTrip)}. Not worth it.` };
  }
  if (flowOf(m) === "sellers") {
    return { act: "skip", why: `${sym} dipped ${p2(-move)}, but sellers lead this hour (${share(m)}). Waiting for buyers.` };
  }
  const flow = flowOf(m) === "buyers" ? ` Buyers lead this hour (${share(m)}).` : "";
  return { act: "buy", cost: c.roundTrip, why: `${sym} slipped ${p2(-move)} below its last few minutes, more than the ${p2(c.roundTrip)} a round trip costs.${flow} Buying the dip.` };
}

export type Exit = { act: "sell"; why: string; cost: number } | { act: "none" };

/** A position up `gain`% on what was paid (buy fee included), with $usd to sell. `take` is the plan's target. */
export function exit(sym: string, gain: number, usd: number, take: number, m?: Market): Exit {
  const c = costs(usd, m);
  const target = Math.max(take, c.oneWay + EDGE_PCT);
  if (gain >= target) {
    return { act: "sell", cost: c.oneWay, why: `${sym} is up ${p2(gain)} on what you paid, past the ${p2(target)} that beats the sale's ${p2(c.oneWay)} cost. Taking some profit.` };
  }
  if (flowOf(m) === "sellers" && gain >= c.oneWay + 0.1) {
    return { act: "sell", cost: c.oneWay, why: `${sym} is up ${p2(gain)} and sellers have taken over this hour (${share(m)}). Taking a smaller profit while it still beats the ${p2(c.oneWay)} cost.` };
  }
  return { act: "none" };
}
