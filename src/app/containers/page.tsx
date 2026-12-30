'use client';

import ContainersView from './ContainersView';
import { useCompany } from '@/contexts/CompanyContext';
import { useT } from '@/contexts/LanguageContext';

// Containers (CRAZE GmbH): contenedores comprados en China y las facturas de cada uno registradas en BC
export default function ContainersPage() {
  const { t } = useT();
  const { selectedCompany } = useCompany();
  return (
    <div className="w-full px-4 md:px-8 py-8">
      <h1 className="text-4xl font-black text-black mb-2">{t('Containers')}</h1>
      <p className="text-gray-700 font-semibold text-sm mb-6">{t('Every container bought in China and which of its invoices are already posted in BC')}</p>
      {selectedCompany === 'CRAZE' ? <ContainersView />
        : <p className="text-sm text-gray-600">{t('Containers is only available for CRAZE GmbH: select it in the menu.')}</p>}
    </div>
  );
}
