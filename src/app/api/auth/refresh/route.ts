import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { AUTH_ENABLED, getSession, setSessionCookie } from '@/lib/auth';

export const dynamic = 'force-dynamic';

// Los permisos van dentro de la cookie de sesión desde el login. Si un administrador los cambia (p. ej. da acceso a
// EDEKA EDI), el menú llama aquí al cambiar de página: se releen de la tabla User y, si han cambiado, se renueva la
// cookie y la página se refresca, sin tener que cerrar sesión.
export async function GET() {
  if (!AUTH_ENABLED) return NextResponse.json({ changed: false });
  const session: any = await getSession();
  const id = Number(session?.id);
  if (!session || !Number.isInteger(id) || id <= 0) return NextResponse.json({ changed: false });
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, username: true, permissions: true } });
  if (!user || user.permissions === session.permissions) return NextResponse.json({ changed: false });
  const res = NextResponse.json({ changed: true });
  await setSessionCookie(res, user);
  return res;
}
