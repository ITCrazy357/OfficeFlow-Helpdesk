import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { setTimeout as delay } from 'node:timers/promises';

import type { PrismaService } from '../../prisma/prisma.service';

type Scope =
  | 'staff'
  | 'sla-policy'
  | 'article-slugs'
  | `article:${number}`
  | `user:${number}`
  | `leave:${number}`
  | `ticket:${number}`
  | `asset:${number}`;

type Policy = 'read' | readonly [Scope, ...Scope[]];
type Options = { maxWait?: number; timeout?: number; attempts?: 2 | 3 };
class StaleSnapshot extends Error {}
export class TransactionConflictException extends ConflictException {}

// TiDB snapshot reads can stay stale even after a locking read waited for a
// writer. Compare the snapshot revisions with current rows in the UPDATE.
// Every overlapping writer must advance at least one common scope in the
// same transaction. A failed claim rolls back even partially acquired scopes.
async function claimScopes(
  tx: Prisma.TransactionClient,
  scopes: readonly Scope[],
) {
  const keys = [...new Set(scopes)].sort();
  const rows = await tx.transactionGuard.findMany({
    where: { scope: { in: keys } },
    orderBy: { scope: 'asc' },
  });
  const existing = new Set(rows.map((row) => row.scope));
  const missing = keys.filter((scope) => !existing.has(scope));
  if (missing.length) {
    const created = await tx.transactionGuard.createMany({
      data: missing.map((scope) => ({ scope })),
      skipDuplicates: true,
    });
    if (created.count !== missing.length) throw new StaleSnapshot();
  }
  if (rows.length) {
    const changed = await tx.transactionGuard.updateMany({
      where: { OR: rows.map(({ scope, revision }) => ({ scope, revision })) },
      data: { revision: { increment: 1 } },
    });
    if (changed.count !== rows.length) throw new StaleSnapshot();
  }
}

// Some dependencies (manager or current assignee) are discovered only after
// reading the parent. The same revision check rejects a stale relationship.
export async function guardRelatedUser(
  prisma: PrismaService,
  tx: Prisma.TransactionClient,
  userId: number,
) {
  if (prisma.isTiDB) await claimScopes(tx, [`user:${userId}`]);
}

function isWriteConflict(error: unknown, tidb: boolean) {
  if (error instanceof StaleSnapshot) return true;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  if (!tidb || !['P2010', 'P2039'].includes(error.code)) return false;
  const adapter = error.meta?.driverAdapterError as
    { cause?: { originalCode?: string; code?: number } } | undefined;
  const code =
    adapter?.cause?.originalCode ?? adapter?.cause?.code ?? error.meta?.code;
  // Never retry a generic driver failure or an ambiguous commit.
  return ['1213', '9007'].includes(String(code));
}

// Only database work belongs in a retried callback. Publish via the outbox
// or after commit. Read-only snapshots never claim or create guard rows.
export async function runConsistentTransaction<T>(
  prisma: PrismaService,
  policy: Policy,
  work: (transaction: Prisma.TransactionClient) => Promise<T>,
  { attempts = 3, ...timing }: Options = {},
): Promise<T> {
  const tidb = prisma.isTiDB;
  const callback =
    tidb && policy !== 'read'
      ? async (tx: Prisma.TransactionClient) => {
          await claimScopes(tx, policy);
          return work(tx);
        }
      : work;

  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(callback, {
        ...timing,
        isolationLevel: tidb
          ? Prisma.TransactionIsolationLevel.RepeatableRead
          : Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (!isWriteConflict(error, tidb)) throw error;
      if (attempt >= attempts) {
        throw new TransactionConflictException(
          'Data changed concurrently. Please try again',
        );
      }
      if (tidb) await delay(10 * attempt + Math.floor(Math.random() * 20));
    }
  }
}
