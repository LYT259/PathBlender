/**
 * Deterministic ordering and identity for route combinations.
 *
 * Ids compare in code-unit order (never locale order), so the same inputs
 * rank the same way on every machine, and every comparison ends in a total
 * order — that is what lets the search truncate its top-K buffer early
 * without ever evicting an item that belongs in the final list.
 */

import type { PickedRoute, RouteCombinationRecord } from './route-search-types';

export function compareRouteIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Display identity of a combination: `slot=route` per slot, joined with `|`. */
export function routeCombinationKey(picks: readonly PickedRoute[]): string {
  return picks.map((pick) => `${pick.slotId}=${pick.routeId}`).join('|');
}

/** Same slot→route mapping, whatever the order of the two lists. Both lists must have unique slot ids. */
export function sameRouteCombination(a: readonly PickedRoute[], b: readonly PickedRoute[]): boolean {
  if (a.length !== b.length) return false;
  const routes = new Map<string, string>();
  for (const pick of a) routes.set(pick.slotId, pick.routeId);
  for (const pick of b) {
    if (routes.get(pick.slotId) !== pick.routeId) return false;
  }
  return true;
}

/**
 * Feasible combinations, best first: shorter finish time, then larger
 * nominal minimum center distance, then stable id order (slot by slot in
 * search order), then enumeration order. An unknown metric never earns an
 * advantage: it sorts after every known value on the same key.
 */
export function compareRouteCombinations(
  a: RouteCombinationRecord,
  b: RouteCombinationRecord,
  slotOrder: readonly string[],
): number {
  if (a.finishS !== b.finishS) {
    if (a.finishS === null) return 1;
    if (b.finishS === null) return -1;
    return (a.finishS as number) < (b.finishS as number) ? -1 : 1;
  }
  if (a.minCenterDistanceM !== b.minCenterDistanceM) {
    if (a.minCenterDistanceM === null) return 1;
    if (b.minCenterDistanceM === null) return -1;
    return (a.minCenterDistanceM as number) > (b.minCenterDistanceM as number) ? -1 : 1;
  }
  const routeOf = (record: RouteCombinationRecord, slotId: string): string | undefined =>
    record.picks.find((pick) => pick.slotId === slotId)?.routeId;
  for (const slotId of slotOrder) {
    const routeA = routeOf(a, slotId);
    const routeB = routeOf(b, slotId);
    if (routeA === undefined || routeB === undefined) continue;
    const compared = compareRouteIds(routeA, routeB);
    if (compared !== 0) return compared;
  }
  const ordinalA = a.ordinal ?? Infinity;
  const ordinalB = b.ordinal ?? Infinity;
  return ordinalA === ordinalB ? 0 : ordinalA < ordinalB ? -1 : 1;
}

/** Product of counts; null as soon as it leaves the safe integer range. A zero count makes it 0. */
export function safeProduct(counts: readonly number[]): number | null {
  let product = 1;
  for (const count of counts) {
    product *= count;
    if (!Number.isSafeInteger(product)) return null;
  }
  return product;
}
