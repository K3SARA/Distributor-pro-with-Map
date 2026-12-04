import { prisma } from './prisma';
import { currentDistributorId } from './tenancy';

// Lists and lookups are limited to the caller's distributor by the Prisma extension, but a
// new row can still point at another distributor's record through an id sent by the client
// (a customer's route, a rep's lorry). Routes call assertOwned on such ids first.

type Owned = 'lorry' | 'route' | 'customer' | 'employee' | 'user';

const LABEL: Record<Owned, string> = {
  lorry: 'Lorry',
  route: 'Route',
  customer: 'Customer',
  employee: 'Employee',
  user: 'User'
};

/** Throws "X not found." when id is set but is not one of the caller's own records. */
export async function assertOwned(kind: Owned, id: unknown): Promise<void> {
  if (!currentDistributorId() || typeof id !== 'string' || !id) return;
  const found = await (prisma as any)[kind].findFirst({ where: { id }, select: { id: true } });
  if (!found) throw new Error(`${LABEL[kind]} not found.`);
}

/** The counter walk-in customer: code WALK-IN, or WALK-IN-<branch> for other distributors. */
export function isWalkIn(customer: { code: string } | null | undefined): boolean {
  return !!customer && customer.code.startsWith('WALK-IN');
}
