'use client';
// Orden por columna para cualquier tabla: clic en la cabecera = descendente (texto: ascendente), otro clic = al revés,
// un tercero = orden original. Uso:
//   const { sorted, SortTh } = useSortable(rows, { date: r => r.date, amount: r => r.amount });
//   <SortTh k="date" className="p-3">{t('Date')}</SortTh> … {sorted.map(…)}
import React, { useCallback, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';

type Val = string | number | null | undefined;

export function useSortable<T, K extends string>(rows: T[], getters: Record<K, (r: T) => Val>) {
  const { t } = useT();
  const [sort, setSort] = useState<{ key: K; dir: 1 | -1 } | null>(null);

  const sortBy = useCallback((key: K, text: boolean) => setSort(p => {
    const first: 1 | -1 = text ? 1 : -1;
    if (p?.key !== key) return { key, dir: first };
    return p.dir === first ? { key, dir: (first * -1) as 1 | -1 } : null;
  }), []);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const get = getters[sort.key];
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      const ex = x === null || x === undefined || x === '', ey = y === null || y === undefined || y === '';
      if (ex || ey) return ex === ey ? 0 : ex ? 1 : -1; // vacíos siempre al final
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * sort.dir;
      return String(x).localeCompare(String(y), undefined, { numeric: true }) * sort.dir;
    });
    // getters es un objeto literal nuevo en cada render; el orden sólo depende de filas y columna
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort]);

  const SortTh = ({ k, children, className = '', right = false }: { k: K; children: React.ReactNode; className?: string; right?: boolean }) => {
    const active = sort?.key === k;
    const isText = !rows.length || typeof getters[k](rows[0]) !== 'number';
    return (
      <th className={className} aria-sort={active ? (sort!.dir === 1 ? 'ascending' : 'descending') : undefined}>
        <button type="button" onClick={() => sortBy(k, isText)} title={t('Sort')}
          className={`inline-flex items-center gap-1 hover:text-gray-900 ${right ? 'flex-row-reverse' : ''} ${active ? 'text-gray-900' : ''}`}>
          {children}
          {active ? (sort!.dir === 1 ? <ArrowUp size={12} /> : <ArrowDown size={12} />) : <ArrowUpDown size={12} className="opacity-30" />}
        </button>
      </th>
    );
  };

  return { sorted, sort, SortTh };
}
