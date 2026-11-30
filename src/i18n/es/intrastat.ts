// Castellano: texto inglés del código → castellano (Intrastat)
const es: Record<string, string> = {
  "Intrastat (CRAZE GmbH)": "Intrastat (CRAZE GmbH)",
  "Dispatches (Versendung)": "Expediciones (Versendung)",
  "(blank)": "(en blanco)",
  "Clear all filters": "Quitar todos los filtros",
  "Intrastat is only available for CRAZE GmbH: select it in the menu.": "Intrastat solo está disponible para CRAZE GmbH: selecciónala en el menú.",
  "Intrastat is only available for CRAZE GmbH.": "Intrastat solo está disponible para CRAZE GmbH.",
  "Reading the sales of the period from BC…": "Leyendo de BC las ventas del periodo…",
  "No intra-EU sales in this period.": "No hay ventas intracomunitarias en este periodo.",
  "Source: BC Documents LM Components of CRAZE GmbH (posted sales invoices and credit memos), without component lines, VAT Bus. Posting Group other than NO UE and a customer VAT No. not starting with DE, as in the Power BI, and only deliveries leaving Germany (ship-to country other than DE). Credit memos are deducted from the invoices. USt-IdNr. without dots or spaces; customers with no EU VAT No. (e.g. Swiss) get QV999999999999. Eigenmasse = quantity × Gross Weight of the item card; Warennummer = first 8 digits of the Tariff No. (for BOM items, that of the component with the highest share of the unit cost); Rechnungsbetrag = line amount in EUR; both rounded to whole numbers per row. Tariff No., origin and description come from the item card as it is today.":
    "Origen: Documents LM Components de BC de CRAZE GmbH (facturas y abonos de venta registrados), sin líneas de componente, con VAT Bus. Posting Group distinto de NO UE y NIF del cliente que no empieza por DE, como en el Power BI, y solo entregas que salen de Alemania (país de envío distinto de DE). Los abonos se restan de las facturas. USt-IdNr. sin puntos ni espacios; los clientes sin NIF de la UE (p. ej. suizos) llevan QV999999999999. Eigenmasse = cantidad × Gross Weight de la ficha del artículo; Warennummer = 8 primeros dígitos del Tariff No. (en los artículos BOM, el del componente que más aporta al coste unitario); Rechnungsbetrag = importe de la línea en EUR; ambos redondeados a enteros por fila. El código arancelario, el origen y la descripción son los de la ficha del artículo hoy.",
  "{n} sales lines ({amount}) are left out because their item has no item card in CRAZE GmbH: {items}": "{n} líneas de venta ({amount}) no salen porque su artículo no tiene ficha en CRAZE GmbH: {items}",
  "Left out because the item has no Tariff No. (services, not goods): {items} · {amount}": "No salen porque el artículo no tiene Tariff No. (servicios, no mercancía): {items} · {amount}",
  "{n} rows are left out because the credit memos leave them at zero or negative ({amount}).": "{n} filas no salen porque los abonos las dejan a cero o en negativo ({amount}).",
};
export default es;
