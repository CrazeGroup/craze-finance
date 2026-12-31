// Revalorización del inventario de CRAZE GmbH a 31/12/2026: el stock de los almacenes se subió por Unit Cost en BC; el que
// estaba en TRANSIT no se tocó en BC y su coste de importación solo está en contabilidad.
// Lista cerrada a esa fecha: no se recalcula. Facturas de China cuyo contenedor seguía en TRANSIT
export const REVALUATION_DATE = '2026-12-31';
const TRANSIT = new Set([
  '2344-GWM-381', '2390-MRM-338', '2402-GWM-400', '2408-MRM-348', '2409-GWM-404', '2412-GWM-406', '2413-MRM-350', '2414-MRM-351',
  '2415-GWM-407', '2416-MRM-352', '2417-GWM-408', '2418-MRM-353', '2419-MRM-354', '2420-GWM-409', '2421-GWM-410', '2422-GWM-411',
  '2423-MRM-355', '2424-MRM-356', '2425-GWM-412', '2426-MRM-357', '2427-MRM-358', '2428-MRM-359', '2429-MRM-360', '2430-MRM-361',
  '2432-MRM-362', '2433-MRM-363', '2434-MRM-364', '2437-MRM-365', '2438-GWM-416',
]);
// Recibidos en parte antes de esa fecha: lo recibido sí se revalorizó y el resto seguía en TRANSIT
const PARTIAL = new Set(['2417-GWM-408']);

export type StockAtRevaluation = 'transit' | 'partial' | 'revalued' | '';

// '' = la mercancía no estaba en el inventario a esa fecha. Con factura de mercancía registrada y fuera de la lista de
// TRANSIT, ya había pasado al almacén
export function stockAtRevaluation(refs: string[], goodsDates: string[], received: string): StockAtRevaluation {
  if (refs.some(r => PARTIAL.has(r))) return 'partial';
  if (refs.some(r => TRANSIT.has(r))) return 'transit';
  return goodsDates.some(d => d <= REVALUATION_DATE) || (!!received && received <= REVALUATION_DATE) ? 'revalued' : '';
}
