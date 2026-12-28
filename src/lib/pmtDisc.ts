// Descuento por pronto pago al liquidar en BANCO (servidor y página). Datos de BC: Remaining Pmt. Disc. Possible y la mayor
// de Pmt. Discount Date / Pmt. Disc. Tolerance Date. Se acepta hasta 7 días después, porque el cobro llega al banco días
// después de que el cliente lo ordena (VEDES, 22.12.2026); pasada la fecha BC no lo concede solo (late)
export const PMT_DISC_GRACE_DAYS = 7;
export type DiscDoc = { remaining: number; pmtDisc?: number; pmtDiscDate?: string };

const cents = (v: number) => Math.round(v * 100);

export function discAt(date: string, d: DiscDoc) {
  if (!d.pmtDisc || !d.pmtDiscDate) return 0;
  return Date.parse(date) - Date.parse(d.pmtDiscDate) <= PMT_DISC_GRACE_DAYS * 86400000 ? d.pmtDisc : 0;
}
export const discLate = (date: string, d: DiscDoc) => !!discAt(date, d) && date > d.pmtDiscDate!;

// Los descuentos con los que los documentos dan justo el importe: ninguno, todos o solo los de algunos. null = no cuadra
export function exactDiscounts(date: string, docs: DiscDoc[], amount: number): number[] | null {
  const discs = docs.map(d => discAt(date, d));
  const gap = docs.reduce((t, d) => t + cents(d.remaining), 0) - cents(amount);
  if (!gap) return docs.map(() => 0);
  if (discs.reduce((t, v) => t + cents(v), 0) === gap) return discs;
  const idx = discs.map((_, i) => i).filter(i => discs[i]).slice(0, 14);
  for (let mask = 1; mask < (1 << idx.length); mask++) {
    const on = idx.filter((_, b) => mask & (1 << b));
    if (on.reduce((t, i) => t + cents(discs[i]), 0) === gap) return discs.map((v, i) => (on.includes(i) ? v : 0));
  }
  return null;
}

// Al elegir documentos a mano: los que cuadran; si no cuadra y se paga menos de lo pendiente, los que BC concede solo (en fecha)
export function takenDiscounts(date: string, docs: DiscDoc[], amount: number): number[] {
  const exact = exactDiscounts(date, docs, amount);
  if (exact) return exact;
  const short = Math.abs(cents(amount)) < Math.abs(docs.reduce((t, d) => t + cents(d.remaining), 0));
  return docs.map(d => (short && !discLate(date, d) ? discAt(date, d) : 0));
}
