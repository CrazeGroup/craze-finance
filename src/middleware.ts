import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { decrypt, encrypt, AUTH_ENABLED } from './lib/auth';

const publicRoutes = ['/login', '/api/auth/login', '/api/auth/logout', '/api/auth/microsoft', '/api/auth/microsoft/callback', '/api/upload'];
// Token de servicio para llamar a la API sin sesión (sincronización horaria de GitHub Actions, scripts de diagnóstico)
const INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN;
const staticAssetRegex = /\.(ico|png|jpg|jpeg|svg|css|js|webp|woff|woff2|ttf|eot)$/;

// Empresa de la pestaña que hace la llamada (cabecera x-craze-company, ver CompanyContext): sustituye en esta petición a
// la cookie craze_selected_company, que es común a todas las pestañas, para que las rutas la lean como siempre
function withTabCompany(request: NextRequest) {
  const raw = request.headers.get('x-craze-company');
  let company = '';
  try { company = raw ? decodeURIComponent(raw).trim() : ''; } catch { /* cabecera no válida */ }
  if (company && company.length <= 100) request.cookies.set('craze_selected_company', company);
  return new Headers(request.headers);
}

export async function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname;
  const headers = withTabCompany(request);
  const next = () => NextResponse.next({ request: { headers } });

  // Login disabled: everything is public, the login page just goes home
  if (!AUTH_ENABLED) {
    if (path === '/login') return NextResponse.redirect(new URL('/', request.url));
    return next();
  }
  
  // Allow public routes
  if (publicRoutes.includes(path) || staticAssetRegex.test(path) || path.startsWith('/_next')) {
    return next();
  }

  const isApi = path.startsWith('/api/');
  if (isApi && INTERNAL_API_TOKEN && request.headers.get('authorization') === `Bearer ${INTERNAL_API_TOKEN}`) {
    return next();
  }

  // Get token
  const token = request.cookies.get('auth-token')?.value;

  // If no token and not a public route, redirect to login (the API answers 401)
  if (!token) {
    if (isApi) return NextResponse.json({ error: 'No hay sesión (o ha caducado): recarga la página e inicia sesión de nuevo.' }, { status: 401 });
    return NextResponse.redirect(new URL('/login', request.url));
  }

  // Verify token
  try {
    const payload = await decrypt(token);
    
    // Authorization based on path
    const permissions: string[] = payload.permissions ? JSON.parse(payload.permissions) : [];
    const isAdmin = permissions.includes('configuracion') || permissions.includes('admin');
    
    // Check specific routes
    if (path.startsWith('/settings') && !isAdmin) {
      return NextResponse.redirect(new URL('/', request.url));
    }
    
    const rootPath = path.split('/')[1] || 'dashboard'; // '' becomes 'dashboard' (home)
    const normalizedRoot = rootPath === '' ? 'dashboard' : rootPath;
    
    // If they don't have permission for this module (and are not an API route like /api/dashboard), block
    // We allow API routes since they might be fetching data for allowed components, 
    // but in a strict setup we'd check API routes too. Let's keep it simple for now and just check main UI routes.
    const protectedUiRoutes = ['dashboard', 'riesgos', 'recobros', 'movimientos', 'pagos', 'cashflow', 'banco', 'cierre-mensual', 'cierre-anual', 'amazon', 'china-payments', 'sales-returns', 'edeka-invoices', 'kam-commissions', 'costs-increase', 'cost-plus', 'settings'];
    
    // Map routes to permission names
    const permissionMap: Record<string, string> = {
      'dashboard': 'dashboard',
      'riesgos': 'riesgos',
      'recobros': 'recobros',
      'movimientos': 'movimientos_abiertos',
      'pagos': 'pagos_proveedor',
      'cashflow': 'cashflow',
      'banco': 'banco',
      'cierre-mensual': 'cierre',
      'cierre-anual': 'cierre',
      'china-payments': 'china_payments',
      'sales-returns': 'sales_returns',
      'edeka-invoices': 'edeka_edi',
      'kam-commissions': 'kam_commissions',
      'costs-increase': 'costs_increase',
      'cost-plus': 'cost_plus'
    };
    
    if (!permissions.includes('admin') && protectedUiRoutes.includes(normalizedRoot) && normalizedRoot !== 'settings') {
      const requiredPermission = permissionMap[normalizedRoot] || normalizedRoot;
      // El editor de usuarios guarda el id del módulo (movimientos, pagos); los usuarios antiguos, el nombre largo
      if (!permissions.includes(requiredPermission) && !permissions.includes(normalizedRoot)) {
        return NextResponse.redirect(new URL('/', request.url));
      }
    }

    // Pass custom header with user info for API routes if needed
    const requestHeaders = headers;
    requestHeaders.set('x-user-id', payload.id as string);
    requestHeaders.set('x-user-username', payload.username as string);
    requestHeaders.set('x-user-permissions', payload.permissions as string);

    const response = NextResponse.next({
      request: {
        headers: requestHeaders,
      }
    });
    // Sesión deslizante: con cada petición, si el token tiene más de 1 h se renueva por otras 24 h, para que no caduque
    // mientras se trabaja (una página abierta, p. ej. OCR, seguía mandando el token caducado → "No autorizado")
    if (typeof payload.iat === 'number' && Date.now() / 1000 - payload.iat > 3600) {
      response.cookies.set({
        name: 'auth-token',
        value: await encrypt({ id: payload.id, username: payload.username, permissions: payload.permissions }),
        httpOnly: true, path: '/', secure: process.env.NODE_ENV === 'production', maxAge: 60 * 60 * 24,
      });
    }
    return response;
  } catch (error) {
    // Invalid token
    const response = isApi ? NextResponse.json({ error: 'La sesión ha caducado: recarga la página e inicia sesión de nuevo.' }, { status: 401 }) : NextResponse.redirect(new URL('/login', request.url));
    response.cookies.delete('auth-token');
    return response;
  }
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
