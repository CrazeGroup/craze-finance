import { chinaCashflowLines } from '@/lib/chinaPayments';
import prisma from '@/lib/prisma';
import { CUSTOMER_INVOICE_TYPES } from '@/lib/documentTypes';

// Movimientos de cashflow (transferencias de clientes, manuales y recurrentes) con saldo acumulado.
// Compartido por la página de Cashflow y el Reporting.
export async function getCashflow(companyId: string, currency: string, showArchived = false) {
  // 1. Initial balance
  const config = await prisma.cashflowConfig.findUnique({ 
    where: { companyId_currencyCode: { companyId, currencyCode: currency } } 
  });
  const INITIAL_BALANCE = config ? config.initialBalance : 0;
  const INITIAL_BALANCE_DATE = config ? config.updatedAt : new Date('2026-07-29T00:00:00Z');

  // Fecha de cada factura: la Confirmed Payment Date de BC gana a la fecha movida a mano en Cashflow (cashflowDate), y esta al vencimiento
  // 2. Fetch Markant invoices (Grouped by confirmedPaymentDate)
  const markantInvoices = await prisma.invoice.findMany({
    where: {
      companyId,
      paymentMethod: 'MARKANT',
      status: { not: 'Closed' },
      type: { in: CUSTOMER_INVOICE_TYPES },
      isArchived: showArchived,
      confirmedPaymentDate: { not: null },
      currencyCode: currency
    }
  });

  const markantGroups = markantInvoices.reduce((acc: any, inv) => {
    const activeDate = inv.confirmedPaymentDate || inv.cashflowDate || inv.dueDate;
    const dateStr = activeDate.toISOString().split('T')[0];

    if (!acc[dateStr]) acc[dateStr] = { amount: 0, invoices: [] };
    acc[dateStr].amount += inv.amount;
    acc[dateStr].invoices.push(inv);
    return acc;
  }, {});

  const markantEntries = Object.keys(markantGroups).map(dateStr => ({
    id: `auto-markant-${dateStr}`,
    date: new Date(dateStr),
    description: 'Markant',
    amount: markantGroups[dateStr].amount,
    isManual: false,
    isGroup: true,
    invoices: markantGroups[dateStr].invoices
  }));

  // 3. Fetch Transfer invoices
  const transferInvoices = await prisma.invoice.findMany({
    where: {
      companyId,
      paymentMethod: 'TRANSFER',
      status: { not: 'Closed' },
      type: { in: CUSTOMER_INVOICE_TYPES },
      isArchived: showArchived,
      currencyCode: currency
    },
    include: { customer: true }
  });

  const groupCompanyNames = ['craze group', 'craze toys', 'craze iberia'];
  const validTransferInvoices = transferInvoices.filter(inv => {
    const name = (inv.customer?.name || '').toLowerCase();
    // Amazon fuera de las líneas automáticas: sus cobros van en las líneas "Amazon" de la API (Update Amazon lines)
    if (name.includes('amazon')) return false;
    return !groupCompanyNames.some(gc => name.includes(gc));
  });

  const transferGroups = validTransferInvoices.reduce((acc: any, inv) => {
    const activeDate = inv.confirmedPaymentDate || inv.cashflowDate || inv.dueDate;
    const dateStr = activeDate.toISOString().split('T')[0];
    const customerName = inv.customer.name;
    const key = `${customerName}|${dateStr}`;

    if (!acc[key]) acc[key] = { amount: 0, date: activeDate, customerName, customer: inv.customer, invoices: [] };
    acc[key].amount += inv.amount;
    acc[key].invoices.push(inv);
    return acc;
  }, {});

  const transferEntries = Object.values(transferGroups).map((group: any) => ({
    id: `auto-transfer-${group.customerName}-${group.date.toISOString()}`,
    date: group.date,
    description: group.customerName,
    amount: group.amount,
    isManual: false,
    isGroup: true,
    customer: group.customer,
    invoices: group.invoices
  }));

  // 4. Fetch Manual Entries
  const manualEntriesFromDb = await prisma.cashflowManualEntry.findMany({
    where: { companyId, currencyCode: currency, isArchived: showArchived }
  });
  const manualEntries = manualEntriesFromDb.map(entry => ({
    id: `manual-${entry.id}`,
    dbId: entry.id,
    date: entry.date,
    description: entry.description,
    amount: entry.amount,
    isManual: true,
    isArchived: entry.isArchived
  }));

  // 4.5 Fetch Recurring Payments
  const recurringPayments = await prisma.recurringPayment.findMany({
    where: { companyId, currencyCode: currency, isActive: true }
  });
  
  const recurringEntries: any[] = [];
  const projectionMonths = 12; // Project 12 months into the future
  const today = new Date();
  // Periodicidad (frequency): weekly = cada 7 días desde la fecha de inicio; el resto = el día del mes cada 1/3/6/12 meses
  const MONTHS_STEP: Record<string, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };

  for (const rec of recurringPayments) {
    const frequency = rec.frequency && (rec.frequency === 'weekly' || MONTHS_STEP[rec.frequency]) ? rec.frequency : 'monthly';
    if (!rec.activeFromDate || (frequency !== 'weekly' && !rec.dayOfMonth)) continue;

    const start = new Date(rec.activeFromDate);
    start.setHours(0, 0, 0, 0);
    // Desde hoy (o la fecha de inicio, si es futura) hasta 12 meses después
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const from = start > todayStart ? start : todayStart;
    const horizon = new Date(from.getFullYear(), from.getMonth() + projectionMonths, from.getDate());

    const dates: Date[] = [];
    if (frequency === 'weekly') {
      for (let d = new Date(start); d <= horizon; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7)) if (d >= from) dates.push(d);
    } else {
      const step = MONTHS_STEP[frequency];
      for (let i = 0; ; i += step) {
        // Día del mes ajustado al último día en meses más cortos (31 → 28/29 en febrero)
        const lastDay = new Date(start.getFullYear(), start.getMonth() + i + 1, 0).getDate();
        const d = new Date(start.getFullYear(), start.getMonth() + i, Math.min(rec.dayOfMonth!, lastDay));
        if (d > horizon) break;
        if (d >= from) dates.push(d);   // solo desde hoy: lo ya pagado está en BC
      }
    }

    for (const projDate of dates) {
      // If the projected date is past an endDate (if it exists), stop
      if (rec.endDate && projDate > rec.endDate) break;
      
      recurringEntries.push({
        id: `recurring-${rec.id}-${projDate.toISOString()}`,
        date: projDate,
        description: `(Recurrente) ${rec.description}`,
        amount: rec.amount || 0,
        isManual: false,
        isGroup: false,
        isRecurring: true
      });
    }
  }

  // 4.6 Pagos a China programados (China Payments: CHINA TRF por Scheduled Payment Date, en directo de BC), en la
  // cuenta de la divisa local; si BC falla, Cashflow sale sin ellos (y lo indica)
  let chinaEntries: any[] = [];
  let chinaError: string | undefined;
  const localCurrency = companyId === 'CRAZE Group AG' ? 'CHF' : 'EUR';
  if (!showArchived && companyId !== 'ALL' && currency === localCurrency) {
    try { chinaEntries = await chinaCashflowLines(companyId); } catch (e: any) { chinaError = e.message || String(e); }
  }

  // 5. Combine and sort
  // NOTA: Markant excluido a petición del usuario.
  const allEntries = [...transferEntries, ...manualEntries, ...recurringEntries, ...chinaEntries];
  
  // Sort oldest to newest
  allEntries.sort((a, b) => a.date.getTime() - b.date.getTime());

  // Filter starting from 29/07/2026? The prompt said: "ha de empezar en 29/07/2026". 
  // We will filter out anything before this date.
  const START_DATE = new Date('2026-07-29T00:00:00Z');
  const filteredEntries = allEntries.filter(e => e.date >= START_DATE);

  // 6. Calculate running balance
  let currentBalance = INITIAL_BALANCE;
  const finalEntries = filteredEntries.map(entry => {
    currentBalance += entry.amount;
    return {
      ...entry,
      balance: currentBalance
    };
  });

  return {
    initialBalance: INITIAL_BALANCE,
    initialBalanceDate: INITIAL_BALANCE_DATE,
    chinaError,
    entries: finalEntries
  };
}
