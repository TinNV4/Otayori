/**
 * Rough cost of a day out for the whole family (yen). Deliberately simple and explainable:
 *  - Train: distance-based fare (≈ Tokyo private/JR lines) + per-spot extra (Fujikyu, in-area loops), round trip.
 *    Kids: under 6 free, 6–11 half, 12+ adult (JR rules).
 *  - Car: fuel (12 km/L, 175 ¥/L) + expressway (~24 ¥/km beyond the first 20 km) + parking.
 *  - Tickets: the spot's typical entry + main ride (data/outing/spots.json `fees`), by age.
 *  - Food: lunch, the same everywhere so it does not change the ranking, but the total is realistic.
 * It is an estimate for comparing places, not a quote — the message says "~".
 */
import { haversineKm } from './signals.ts';
import { CostEstimate, Home, Household, Spot } from './types.ts';

const round10 = (x: number) => Math.round(x / 10) * 10;
const round100 = (x: number) => Math.round(x / 100) * 100;

export const LUNCH = { adult: 1500, child: 800 } as const;

/** One-way adult rail fare for a distance, yen. */
export function railFare(km: number): number {
  return round10(120 + 11 * km);
}

export function estimateCost(spot: Spot, home: Home, hh: Household): CostEstimate {
  const straight = haversineKm(home, spot);
  const kids = hh.kids;
  let transport: number;
  if (hh.car) {
    const road = straight * 1.3;
    const fuel = ((road * 2) / 12) * 175;
    const tolls = road > 30 ? (road - 20) * 2 * 24 : 0;
    transport = fuel + tolls + (spot.parking ?? 1000);
  } else {
    const adultFare = railFare(straight * 1.2) + (spot.transit_extra?.adult ?? 0);
    const childFare = round10(adultFare / 2);
    const perKid = (age: number) => (age < 6 ? 0 : age < 12 ? childFare : adultFare);
    transport = 2 * (hh.adults * adultFare + kids.reduce((s, a) => s + perKid(a), 0));
  }

  let tickets: number | null = null;
  if (spot.fees) {
    const f = spot.fees;
    const perKid = (age: number) => (age < f.free_under ? 0 : age <= f.child_max ? f.child : f.adult);
    tickets = hh.adults * f.adult + kids.reduce((s, a) => s + perKid(a), 0);
  }

  const food = hh.adults * LUNCH.adult + kids.filter(a => a >= 3).length * LUNCH.child;
  // Round each part, then add them up, so the line the family reads adds up exactly.
  const t = round100(transport);
  const k = tickets === null ? null : round100(tickets);
  const fd = round100(food);
  return { transport: t, tickets: k, food: fd, total: t + (k ?? 0) + fd, mode: hh.car ? 'car' : 'train', tickets_note: spot.fees?.note_vi };
}

/** 0 ¥ extra (beyond lunch) = 1 … 25.000 ¥ or more = 0. Lunch is excluded so it does not flatten the scale. */
export function costScore(c: CostEstimate): number {
  const spend = c.total - c.food;
  return Math.max(0, Math.min(1, 1 - spend / 25000));
}

/** 8400 → "8.400¥" (Vietnamese thousands separator). */
export const yen = (n: number) => `${Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}¥`;

export function householdLabel(hh: Household): string {
  const kids = hh.kids.length ? ` + ${hh.kids.length} bé (${hh.kids.join(', ')} tuổi)` : '';
  return `${hh.adults} người lớn${kids}, ${hh.car ? 'đi ô tô' : 'đi tàu'}`;
}

/** "💴 ~8.400¥ cả nhà: tàu 2.000¥ · cáp treo khứ hồi 2.400¥ · ăn trưa 3.800¥" */
export function costLine(c: CostEstimate): string {
  const parts = [
    `${c.mode === 'car' ? 'xăng+cầu đường+đỗ xe' : 'tàu'} ${yen(c.transport)}`,
    // Only the first clause of the note ("vé vào; dưới 15 tuổi miễn phí" → "vé vào").
    c.tickets === null ? 'vé: chưa rõ' : c.tickets > 0 ? `${c.tickets_note?.split(';')[0] || 'vé'} ${yen(c.tickets)}` : 'vé miễn phí',
    `ăn trưa ${yen(c.food)}`,
  ];
  return `💴 ~${yen(c.total)} cả nhà: ${parts.join(' · ')}`;
}
