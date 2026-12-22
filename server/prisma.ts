import { Prisma, PrismaClient } from '@prisma/client';
import { CHILD_SCOPED, DIRECT_SCOPED, WHERE_OPERATIONS, currentDistributorId, runInTransaction } from './tenancy';
import { audited, setAuditClient } from './audit';
import { checkPeriodLock, setPeriodLockClient } from './periodLock';

/** The plain client: no distributor limits. Only for startup jobs and the auth lookup. */
export const basePrisma = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error']
});

// Per model: the to-one relation fields whose foreign key lives on the model, and whether the
// model has a `distributor` relation. Used to write distributorId in the form Prisma accepts.
const modelInfo = new Map<string, { fkRelations: Set<string>; hasDistributorRelation: boolean }>();
for (const m of Prisma.dmmf.datamodel.models) {
  const fkRelations = new Set(
    m.fields.filter(f => f.kind === 'object' && (f.relationFromFields?.length || 0) > 0).map(f => f.name)
  );
  modelInfo.set(m.name, { fkRelations, hasDistributorRelation: fkRelations.has('distributor') });
}

function addFilter(where: any, filter: Record<string, unknown>) {
  if (!where) return { ...filter };
  const and = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
  return { ...where, AND: [...and, filter] };
}

/** Stamps the distributor on data for a create of a directly scoped model. */
function stampDistributor(model: string, data: any, distributorId: string) {
  if (!data || typeof data !== 'object') return data;
  const info = modelInfo.get(model);
  const out = { ...data };
  // "Checked" input (uses relation objects such as customer: { connect }) cannot take a raw
  // foreign key, so the distributor goes in as a relation there too.
  const checked = !!info && [...info.fkRelations].some(rel => rel in out && rel !== 'distributor');
  if (info?.hasDistributorRelation && (checked || 'distributor' in out)) {
    delete out.distributorId;
    out.distributor = { connect: { id: distributorId } };
  } else {
    delete out.distributor;
    out.distributorId = distributorId;
  }
  return out;
}

/**
 * Inside a distributor scope (see ./tenancy.ts), every query on a distributor's data is limited
 * to that distributor, and new rows are stamped with it. Head office and startup run unscoped.
 *
 * Typed as the plain client: the extension only rewrites query arguments, so results are the
 * same shape, and the existing Prisma.TransactionClient parameters keep working.
 */
const extended = basePrisma.$extends({
  name: 'distributor-scope-and-audit',
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        // Every change is recorded in the audit trail (./audit.ts), after the distributor
        // limits below have been applied to the arguments.
        // Records dated in a closed month cannot change (./periodLock.ts).
        const distributorId = currentDistributorId();
        if (!distributorId || !model) {
          await checkPeriodLock(model, operation, args);
          return audited(model, operation, args, query);
        }

        const direct = DIRECT_SCOPED.has(model);
        const child = CHILD_SCOPED[model];
        if (!direct && !child) {
          await checkPeriodLock(model, operation, args);
          return audited(model, operation, args, query);
        }

        const filter = direct ? { distributorId } : child(distributorId);
        const a: any = { ...(args as any) };

        if (WHERE_OPERATIONS.has(operation)) {
          a.where = addFilter(a.where, filter);
        }
        if (direct) {
          if (operation === 'create') a.data = stampDistributor(model, a.data, distributorId);
          if (operation === 'upsert') a.create = stampDistributor(model, a.create, distributorId);
          if (operation === 'createMany' || operation === 'createManyAndReturn') {
            a.data = Array.isArray(a.data)
              ? a.data.map((row: any) => ({ ...row, distributorId }))
              : { ...a.data, distributorId };
          }
          // Moving a row to another distributor is never allowed from inside a scope.
          if (operation === 'update' || operation === 'updateMany' || operation === 'upsert') {
            const key = operation === 'upsert' ? 'update' : 'data';
            if (a[key] && typeof a[key] === 'object') {
              const { distributorId: _d, distributor: _r, ...rest } = a[key];
              a[key] = rest;
            }
          }
        }
        await checkPeriodLock(model, operation, a);
        return audited(model, operation, a, query);
      }
    }
  }
});

/**
 * The client the app uses. prisma.$transaction(async tx => ...) is wrapped so that code inside
 * the callback is known to run in that transaction: audit entries are then written in it too,
 * and roll back with it. (Only the callback form is used; the array form cannot be wrapped.)
 */
export const prisma = new Proxy(extended, {
  get(target: any, prop, receiver) {
    if (prop === '$transaction') {
      return (arg: any, options?: any) => {
        if (typeof arg !== 'function') {
          throw new Error('Use prisma.$transaction(async tx => ...): the array form is not audited.');
        }
        return target.$transaction((tx: unknown) => runInTransaction(tx, () => arg(tx)), options);
      };
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  }
}) as unknown as PrismaClient;
setAuditClient(prisma);
setPeriodLockClient(basePrisma);
export type { PrismaClient };
