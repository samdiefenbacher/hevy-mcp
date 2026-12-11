// Hevy stores every weight in kg. People who log in pounds see odd numbers
// through the API (135 lb comes back as 61.23497 kg), so convert exactly.

export const KG_PER_LB = 0.45359237;

export function lbToKg(lb: number): number {
  return lb * KG_PER_LB;
}

export function kgToLb(kg: number): number {
  return kg / KG_PER_LB;
}

export function round(value: number, places = 1): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}
