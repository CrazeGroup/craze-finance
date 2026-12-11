// Excel del bloque 3 del cálculo cost plus (reparto de la factura por mes): por cada concepto una fila con el importe y
// dos con CRAZE GmbH y CRAZE Group AG, una columna por mes y el total del año, como la tabla de la página.
// exceljs se carga solo al exportar.

export type XlsRow = { label: string; entity: string; kind: 'concept' | 'base' | 'markup' | 'total'; main: boolean; values: (number | null)[]; total: number };

const EUR_FMT = '#,##0.00 [$€-de-DE];[Red]-#,##0.00 [$€-de-DE]';

export async function downloadCostPlusXlsx(opts: { title: string; subtitle: string; months: string[]; rows: XlsRow[]; headers: { concept: string; entity: string; total: string }; file: string }) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Cost plus', { views: [{ state: 'frozen', xSplit: 2, ySplit: 4, showGridLines: false }] });
  ws.columns = [{ width: 30 }, { width: 28 }, ...opts.months.map(() => ({ width: 15 })), { width: 16 }];
  ws.addRow([opts.title]).font = { bold: true, size: 14 };
  ws.addRow([opts.subtitle]).font = { italic: true, color: { argb: 'FF6B7280' } };
  ws.addRow([]);
  const head = ws.addRow([opts.headers.concept, opts.headers.entity, ...opts.months, opts.headers.total]);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } }; c.alignment = { horizontal: 'center' }; });
  for (const r of opts.rows) {
    const row = ws.addRow([r.main ? r.label : '', r.entity, ...r.values.map(v => (v === null ? '–' : v)), r.total]);
    for (let i = 3; i <= opts.months.length + 3; i++) { row.getCell(i).numFmt = EUR_FMT; row.getCell(i).alignment = { horizontal: 'right' }; }
    if (r.main) row.font = { bold: true };
    else row.font = { color: { argb: r.kind === 'total' ? 'FFC8186C' : 'FF4B5563' }, bold: r.kind === 'total' };
    if (r.kind === 'total') row.eachCell({ includeEmpty: true }, c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE8F1' } }; });
    else if (r.kind === 'base') row.eachCell({ includeEmpty: true }, c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }; });
    if (r.main) row.eachCell({ includeEmpty: true }, c => { c.border = { top: { style: r.kind === 'total' || r.kind === 'base' ? 'medium' : 'thin', color: { argb: 'FF9CA3AF' } } }; });
  }
  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url; a.download = opts.file;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
