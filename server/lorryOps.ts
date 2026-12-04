import { Prisma } from '@prisma/client';
import { nextDocumentNumber, NUMBERS, dateStamp } from './numbering';
import { CheckOptions, lockAndCheckAvailability, normalizeLines } from './stock';

// ========================================================
// LORRY LOADING AND UNLOADING (warehouse <-> lorry), inside the caller's transaction.
// Shared by the lorry routes and the pre-order flow.
// ========================================================

type Db = Prisma.TransactionClient;

const loadingInclude = {
  lorry: { include: { route: true } },
  items: { include: { product: true } }
} as const;

/** The lorry's open loading sheet (LOADED or IN_TRANSIT), newest first. */
export function findActiveLoading(db: Db, lorryId: string) {
  return db.lorryLoading.findFirst({
    where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
    orderBy: { date: 'desc' },
    include: { items: true }
  });
}

export interface LoadInput {
  lorryId: string;
  /** [{ productId, quantity, freeQuantity }] */
  items: unknown;
  notes?: string;
  /** Add to the lorry's open loading sheet instead of starting a new one, when there is one. */
  appendToActiveLoading?: boolean;
  /** Reservation handling for the availability check. */
  check?: CheckOptions;
}

/**
 * Moves stock from the warehouse onto a lorry: checks available stock (locking the products),
 * reduces warehouse stock, records LORRY_LOAD movements, adds lorry stock, and records the
 * loading sheet. Throws StockShortfallError when stock is short; nothing is changed then.
 */
export async function loadLorryInTx(tx: Db, input: LoadInput) {
  const lines = normalizeLines(input.items);
  if (lines.length === 0) throw new Error('At least one item with a quantity is required for loading.');

  // Lock and check first: on SQLite this takes the write lock before any other read.
  await lockAndCheckAvailability(tx, lines, input.check);

  const { lorryId } = input;
  const lorry = await tx.lorry.findUniqueOrThrow({ where: { id: lorryId }, include: { route: true } });

  const active = input.appendToActiveLoading ? await findActiveLoading(tx, lorryId) : null;
  const loading = active || await tx.lorryLoading.create({
    data: {
      loadingNumber: await nextDocumentNumber(tx, NUMBERS.loading(dateStamp())),
      lorryId,
      routeId: lorry.routeId,
      status: 'LOADED',
      notes: input.notes?.trim() || `Morning dispatch for route ${lorry.route?.name || 'Assigned Route'}`
    },
    include: { items: true }
  });

  let totalLoadedUnits = 0;
  for (const { productId, quantity: qty, freeQuantity: freeQty } of lines) {
    totalLoadedUnits += qty + freeQty;

    // 1. Warehouse stock out
    await tx.product.update({
      where: { id: productId },
      data: {
        currentStock: qty > 0 ? { decrement: qty } : undefined,
        freeStock: freeQty > 0 ? { decrement: freeQty } : undefined
      }
    });
    if (qty > 0) {
      await tx.stockMovement.create({
        data: {
          productId, type: 'LORRY_LOAD', quantity: -qty, isFreeIssue: false,
          referenceId: loading.loadingNumber,
          notes: `Loaded into Lorry ${lorry.vehicleNumber} (${lorry.driverName})`
        }
      });
    }
    if (freeQty > 0) {
      await tx.stockMovement.create({
        data: {
          productId, type: 'LORRY_LOAD', quantity: -freeQty, isFreeIssue: true,
          referenceId: loading.loadingNumber,
          notes: `Free issue stock loaded into Lorry ${lorry.vehicleNumber} (${lorry.driverName})`
        }
      });
    }

    // 2. Lorry stock in
    await tx.lorryStock.upsert({
      where: { lorryId_productId: { lorryId, productId } },
      update: { quantity: { increment: qty }, freeQuantity: { increment: freeQty } },
      create: { lorryId, productId, quantity: qty, freeQuantity: freeQty }
    });

    // 3. Loading sheet line
    const existingItem = loading.items.find(li => li.productId === productId);
    if (existingItem) {
      await tx.lorryLoadingItem.update({
        where: { id: existingItem.id },
        data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
      });
    } else {
      await tx.lorryLoadingItem.create({
        data: {
          loadingId: loading.id, productId,
          loadedQty: qty, loadedFreeQty: freeQty,
          soldQty: 0, freeQty: 0, returnedQty: 0, returnedFreeQty: 0, discrepancyQty: 0
        }
      });
    }
  }

  return tx.lorryLoading.update({
    where: { id: loading.id },
    data: { totalLoadedItems: { increment: totalLoadedUnits } },
    include: loadingInclude
  });
}

export interface UnloadInput {
  lorryId: string;
  /** [{ productId, quantity, freeQuantity }] */
  items: unknown;
  notes?: string;
}

/**
 * Moves stock from a lorry back to the warehouse: checks lorry stock, reduces it, adds
 * warehouse stock, records LORRY_UNLOAD movements, and lowers the open loading sheet's
 * loaded counts.
 */
export async function unloadLorryInTx(tx: Db, input: UnloadInput) {
  const lines = normalizeLines(input.items);
  if (lines.length === 0) throw new Error('At least one item with a quantity is required for unloading.');
  const { lorryId, notes } = input;

  const lorry = await tx.lorry.findUniqueOrThrow({ where: { id: lorryId }, include: { route: true } });

  // Verify lorry stock for every line first
  for (const { productId, quantity: qty, freeQuantity: freeQty } of lines) {
    const lorryStock = await tx.lorryStock.findUnique({
      where: { lorryId_productId: { lorryId, productId } },
      include: { product: true }
    });
    const product = lorryStock?.product || await tx.product.findUniqueOrThrow({ where: { id: productId } });
    const availRegular = lorryStock?.quantity || 0;
    const availFree = lorryStock?.freeQuantity || 0;
    if (qty > 0 && availRegular < qty) {
      throw new Error(`Cannot unload ${qty} units of "${product.name}". Only ${availRegular} regular units available in Lorry ${lorry.vehicleNumber}.`);
    }
    if (freeQty > 0 && availFree < freeQty) {
      throw new Error(`Cannot unload ${freeQty} free units of "${product.name}". Only ${availFree} free units available in Lorry ${lorry.vehicleNumber}.`);
    }
  }

  const activeLoading = await findActiveLoading(tx, lorryId);
  const referenceId = activeLoading?.loadingNumber || `UNLOAD-${Date.now().toString().slice(-6)}`;

  let totalUnloadedUnits = 0;
  for (const { productId, quantity: qty, freeQuantity: freeQty } of lines) {
    totalUnloadedUnits += qty + freeQty;

    await tx.lorryStock.update({
      where: { lorryId_productId: { lorryId, productId } },
      data: {
        quantity: qty > 0 ? { decrement: qty } : undefined,
        freeQuantity: freeQty > 0 ? { decrement: freeQty } : undefined
      }
    });
    await tx.product.update({
      where: { id: productId },
      data: {
        currentStock: qty > 0 ? { increment: qty } : undefined,
        freeStock: freeQty > 0 ? { increment: freeQty } : undefined
      }
    });
    if (qty > 0) {
      await tx.stockMovement.create({
        data: {
          productId, type: 'LORRY_UNLOAD', quantity: qty, isFreeIssue: false, referenceId,
          notes: notes?.trim() || `Unloaded from Lorry ${lorry.vehicleNumber} (${lorry.driverName}) back to Central Warehouse`
        }
      });
    }
    if (freeQty > 0) {
      await tx.stockMovement.create({
        data: {
          productId, type: 'LORRY_UNLOAD', quantity: freeQty, isFreeIssue: true, referenceId,
          notes: notes?.trim() || `Free issue stock unloaded from Lorry ${lorry.vehicleNumber} back to Central Warehouse`
        }
      });
    }

    const loadingItem = activeLoading?.items.find(li => li.productId === productId);
    if (loadingItem) {
      await tx.lorryLoadingItem.update({
        where: { id: loadingItem.id },
        data: {
          loadedQty: Math.max(0, loadingItem.loadedQty - qty),
          loadedFreeQty: Math.max(0, (loadingItem.loadedFreeQty || 0) - freeQty)
        }
      });
    }
  }

  if (activeLoading) {
    await tx.lorryLoading.update({
      where: { id: activeLoading.id },
      data: { totalLoadedItems: Math.max(0, activeLoading.totalLoadedItems - totalUnloadedUnits) }
    });
  }

  return {
    success: true,
    totalUnloadedItems: totalUnloadedUnits,
    message: `Successfully unloaded ${totalUnloadedUnits} units from Lorry ${lorry.vehicleNumber} back to Central Warehouse.`
  };
}
