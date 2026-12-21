'use client';

import { useEffect, useState, useMemo } from 'react';
import { CustomerCard } from '@/components/CustomerCard';
import { RefreshCcw, Download } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';
import { useCompany, companyLabel } from '@/contexts/CompanyContext';

export default function Dashboard() {
  const [customers, setCustomers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const { t, tx } = useT();
  const { selectedCompany } = useCompany();

  // Filtros y ordenación
  const [showZeroBalance, setShowZeroBalance] = useState(true);
  const [sortMode, setSortMode] = useState<string>('none');
  const [paymentFilters, setPaymentFilters] = useState<string[]>([]);
  const [statusFilters, setStatusFilters] = useState<string[]>([]);
  const [layoutMode, setLayoutMode] = useState<'grid' | 'list'>('grid');
  const [searchQuery, setSearchQuery] = useState('');

  const fetchCustomers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/customers', { cache: 'no-store' });
      const data = await res.json();
      if (Array.isArray(data)) {
        setCustomers(data);
      }
    } catch (error) {
      console.error('Failed to fetch customers', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchCustomers();
  }, []);

  const paymentMethods = Array.from(new Set(customers.map(c => c.paymentMethod || 'Empty'))).filter(Boolean) as string[];
  const statuses = Array.from(new Set(customers.map(c => c.calculatedRisk || 'Unknown'))).filter(Boolean) as string[];

  const filteredAndSortedCustomers = useMemo(() => {
    let result = [...customers];
    
    if (searchQuery) {
      const q = searchQuery.toLowerCase().trim();
      result = result.filter(c => 
        (c.name && c.name.toLowerCase().includes(q)) || 
        (String(c.bcId || '').toLowerCase().includes(q))
      );
    }

    if (!showZeroBalance) {
      result = result.filter(c => c.balance !== 0);
    }
    
    if (paymentFilters.length > 0) {
      result = result.filter(c => paymentFilters.includes(c.paymentMethod || 'Empty'));
    }
    
    if (statusFilters.length > 0) {
      result = result.filter(c => statusFilters.includes(c.calculatedRisk || 'Unknown'));
    }
    
    if (sortMode === 'balance') {
      result.sort((a, b) => b.balance - a.balance);
    } else if (sortMode === 'riskLimit') {
      result.sort((a, b) => b.riskLimit - a.riskLimit);
    }
    
    return result;
  }, [customers, showZeroBalance, sortMode, paymentFilters, statusFilters, searchQuery]);

  // Exports the customers currently shown (search, filters and sort applied)
  const exportExcel = async () => {
    const XLSX = await import('xlsx');
    const rows = filteredAndSortedCustomers.map(c => ({
      'ID': c.bcId || '',
      [t('Name')]: c.name || '',
      [t('Method of Payment')]: c.paymentMethod || '',
      [t('Open Balance')]: Number(c.balance) || 0,
      [t('Overdue Balance')]: Number(c.overdueBalance) || 0,
      [t('Risk Limit')]: Number(c.riskLimit) || 0,
      [t('Status')]: c.calculatedRisk ? tx(c.calculatedRisk) : '',
      [t('Suggested Action')]: c.suggestedAction ? tx(c.suggestedAction) : '',
    }));
    const sheet = XLSX.utils.json_to_sheet(rows);
    const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    for (let r = 1; r <= range.e.r; r++) {
      for (const col of [3, 4, 5]) {
        const cell = sheet[XLSX.utils.encode_cell({ r, c: col })];
        if (cell) cell.z = '#,##0.00';
      }
    }
    sheet['!cols'] = [{ wch: 10 }, { wch: 40 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 22 }, { wch: 50 }];
    sheet['!autofilter'] = { ref: sheet['!ref'] || 'A1' };
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Risk Analysis');
    const company = companyLabel(selectedCompany).replace(/[^\w-]+/g, '_');
    XLSX.writeFile(wb, `Risk_Analysis_${company}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  return (
    <div className="min-h-screen bg-slate-50 p-8 pb-32">
      <div className="w-full">
        <header className="flex justify-between items-end mb-8">
          <div>
            <h1 className="text-4xl font-black text-black tracking-tight">
              {t('Risk Analysis')}
            </h1>
            <p className="text-gray-700 font-semibold font-medium mt-2">{t('Financial Optimisation - Craze')}</p>
          </div>
          <div className="flex items-center gap-2">
          <button
            onClick={exportExcel}
            disabled={loading || filteredAndSortedCustomers.length === 0}
            className="flex items-center gap-2 bg-white hover:bg-gray-200 text-gray-900 px-4 py-2 rounded-lg transition-all border border-gray-200 disabled:opacity-50"
          >
            <Download size={18} />
            {t('Export Excel')}
          </button>
          <button 
            onClick={fetchCustomers}
            className="flex items-center gap-2 bg-white/10 hover:bg-gray-200 text-gray-900 px-4 py-2 rounded-lg transition-all backdrop-blur-sm border border-gray-200"
          >
            <RefreshCcw size={18} className={loading ? 'animate-spin' : ''} />
            {t('Refresh Data')}
          </button>
          </div>
        </header>

        {/* Controls */}
        <div className="bg-gray-50 p-4 rounded-xl border border-gray-200 backdrop-blur-sm mb-6 flex flex-wrap gap-4 items-center justify-between">
          <div className="flex flex-wrap gap-4 items-center">
            {/* Search Input */}
            <input
              type="text"
              placeholder={t('Search customer by name or ID...')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="bg-white text-sm text-gray-900 px-3 py-1.5 rounded border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black min-w-[200px]"
            />

            {/* Show zero balance toggle */}
            <button 
              onClick={() => setShowZeroBalance(!showZeroBalance)}
              className={`px-3 py-1.5 rounded text-sm transition-colors border ${showZeroBalance ? 'bg-gray-200 text-black border-gray-300' : 'bg-white text-gray-700 font-semibold border-gray-200'}`}
            >
              {showZeroBalance ? t('Hide Zero Balance') : t('Show Zero Balance')}
            </button>
            
            {/* Sort mode */}
            <select 
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value)}
              className="bg-white text-sm text-gray-900 px-3 py-1.5 rounded border border-gray-200 focus:outline-none"
            >
              <option value="none">{t('Sort by...')}</option>
              <option value="balance">{t('Open Balance (High to Low)')}</option>
              <option value="riskLimit">{t('Risk Limit (High to Low)')}</option>
            </select>
            
            {/* Payment filter */}
            <div className="flex flex-wrap gap-2 items-center bg-white p-1.5 rounded border border-gray-200 shadow-sm">
              <span className="text-xs text-gray-700 font-semibold px-2 uppercase tracking-wider font-bold">{t('Payments:')}</span>
              {paymentMethods.map(pm => (
                <button
                  key={pm}
                  onClick={() => setPaymentFilters(prev => prev.includes(pm) ? prev.filter(p => p !== pm) : [...prev, pm])}
                  className={`text-xs px-2.5 py-1 rounded-full transition-colors font-medium border ${paymentFilters.includes(pm) ? 'bg-black text-white border-black shadow-sm' : 'bg-gray-50 text-gray-600 hover:bg-gray-100 border-transparent'}`}
                >
                  {pm}
                </button>
              ))}
            </div>

            {/* Status filter */}
            <div className="flex flex-wrap gap-2 items-center bg-white p-1.5 rounded border border-gray-200 shadow-sm">
              <span className="text-xs text-gray-700 font-semibold px-2 uppercase tracking-wider font-bold">{t('Status:')}</span>
              {statuses.map(s => (
                <button
                  key={s}
                  onClick={() => setStatusFilters(prev => prev.includes(s) ? prev.filter(p => p !== s) : [...prev, s])}
                  className={`text-xs px-2.5 py-1 rounded-full transition-colors font-medium border ${statusFilters.includes(s) ? 'bg-black text-white border-black shadow-sm' : 'bg-gray-50 text-gray-600 hover:bg-gray-100 border-transparent'}`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
          
          <div className="flex items-center gap-2">
            <button 
              onClick={() => setLayoutMode('grid')}
              className={`text-sm px-3 py-1.5 rounded transition-colors ${layoutMode === 'grid' ? 'bg-gray-200 text-gray-900' : 'bg-gray-50 text-gray-900 font-bold hover:bg-gray-200'}`}
            >
              {t('Grid')}
            </button>
            <button 
              onClick={() => setLayoutMode('list')}
              className={`text-sm px-3 py-1.5 rounded transition-colors ${layoutMode === 'list' ? 'bg-gray-200 text-gray-900' : 'bg-gray-50 text-gray-900 font-bold hover:bg-gray-200'}`}
            >
              {t('List')}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center items-center h-64">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-emerald-400"></div>
          </div>
        ) : customers.length === 0 ? (
          <div className="text-center py-20 bg-gray-50 rounded-2xl border border-gray-200 backdrop-blur-sm">
            <p className="text-xl text-gray-800 font-medium">{t('There are no customers in the database.')}</p>
            <p className="text-sm text-gray-900 font-bold mt-2">{t('Go to Settings to upload the Excel file or configure the API.')}</p>
          </div>
        ) : filteredAndSortedCustomers.length === 0 ? (
          <div className="text-center py-20 bg-gray-50 rounded-2xl border border-gray-200 backdrop-blur-sm">
            <p className="text-xl text-gray-800 font-medium">{t('No customer matches the applied filters.')}</p>
          </div>
        ) : (
          <div className={layoutMode === 'grid' ? "grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6" : "flex flex-col gap-4"}>
            {filteredAndSortedCustomers.map((customer) => (
              <CustomerCard key={customer.id} customer={customer} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
