import prisma from '@/lib/prisma';
import { getAccessToken } from '@/lib/bcSync';

export type BcContext = {
  token: string;
  companyName: string;          // Nombre exacto de la empresa en BC
  apiBase: string;              // API estándar v2.0, ya con /companies(id)
  customApiBase: string;        // API custom craze/integrations, ya con /companies(id)
  odataCompanyBase: string;     // ODataV4, ya con /Company('nombre')
};

// Prepara token y URLs base de BC para una empresa (companyId de la app = nombre de empresa en BC)
// Scripts locales: con BC_TENANT_ID / BC_CLIENT_ID / BC_CLIENT_SECRET (+ BC_ENVIRONMENT) en el .env no se lee la base de
// datos (útil cuando el puerto de Postgres no es accesible); en Vercel no están definidas y se usa la fila de /settings.
const envConfig = () => process.env.BC_TENANT_ID && process.env.BC_CLIENT_ID && process.env.BC_CLIENT_SECRET
  ? { tenantId: process.env.BC_TENANT_ID, clientId: process.env.BC_CLIENT_ID, clientSecret: process.env.BC_CLIENT_SECRET, environment: process.env.BC_ENVIRONMENT || 'Production' }
  : null;

export async function getBcContext(companyName: string): Promise<BcContext> {
  const config = envConfig() || await prisma.businessCentralConfig.findUnique({ where: { id: 1 } });
  if (!config || !config.tenantId || !config.clientId || !config.clientSecret) {
    throw new Error('The Business Central configuration is incomplete. Please fill in all fields in Settings.');
  }

  const token = await getAccessToken(config.tenantId, config.clientId, config.clientSecret);
  const root = `https://api.businesscentral.dynamics.com/v2.0/${config.tenantId}/${config.environment}`;

  const compRes = await fetch(`${root}/api/v2.0/companies`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  if (!compRes.ok) throw new Error(`Could not fetch the BC companies: ${await compRes.text()}`);
  const compData = await compRes.json();
  const company = compData.value.find((c: any) => c.name.toLowerCase() === companyName.toLowerCase());
  if (!company) throw new Error(`Company "${companyName}" not found in Business Central.`);

  const escapedName = company.name.replace(/'/g, "''");
  return {
    token,
    companyName: company.name,
    apiBase: `${root}/api/v2.0/companies(${company.id})`,
    customApiBase: `${root}/api/craze/integrations/v1.0/companies(${company.id})`,
    odataCompanyBase: `${root}/ODataV4/Company('${encodeURIComponent(escapedName)}')`,
  };
}

// Descarga todas las páginas de una consulta OData (páginas de hasta 20.000 filas)
export async function bcFetchAll(url: string, token: string, timeoutMs = 45000): Promise<any[]> {
  let nextUrl: string | null = url;
  const results: any[] = [];
  let pages = 0;

  while (nextUrl && pages < 200) {
    pages++;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res: Response = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', Prefer: 'odata.maxpagesize=20000' },
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`BC query failed (${res.status}): ${await res.text()}`);
      const data: any = await res.json();
      if (Array.isArray(data.value)) results.push(...data.value);
      const newNext: string | null = data['@odata.nextLink'] || null;
      nextUrl = newNext === nextUrl ? null : newNext;
    } catch (error: any) {
      if (error.name === 'AbortError') {
        throw new Error(`Business Central took more than ${timeoutMs / 1000} seconds to respond.`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return results;
}

// Construye una URL OData con parámetros ($filter, $select...) codificados
export function odataUrl(base: string, params: Record<string, string | undefined>): string {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join('&');
  return query ? `${base}?${query}` : base;
}

// Descarga una tabla grande en paralelo, partiendo por rangos del campo de nº de movimiento.
// El nº de filas ($count) sirve de referencia para los rangos (algunos servicios, como las Query de BC,
// no admiten $orderby); el último rango queda abierto. `extraFilter` se combina con el rango.
// timeoutMs: espera máxima de cada página (tablas como Item Ledger Entries tardan más de 45 s por rango).
export async function bcFetchByEntryRanges(
  base: string, token: string, entryField: string, select: string, extraFilter: string, parts = 6, timeoutMs = 45000
): Promise<any[]> {
  const res = await fetch(`${base}/$count`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`BC query failed (${res.status}): ${await res.text()}`);
  const count = parseInt((await res.text()).replace(/[^0-9]/g, ''), 10) || 0;
  const size = Math.max(1, Math.ceil(count / parts));
  const chunks = await Promise.all(Array.from({ length: parts }, (_, i) => {
    const range = i === parts - 1
      ? `${entryField} gt ${i * size}`
      : `${entryField} gt ${i * size} and ${entryField} le ${(i + 1) * size}`;
    return bcFetchAll(odataUrl(base, { $select: select, $filter: extraFilter ? `${range} and ${extraFilter}` : range }), token, timeoutMs);
  }));
  return chunks.flat();
}
