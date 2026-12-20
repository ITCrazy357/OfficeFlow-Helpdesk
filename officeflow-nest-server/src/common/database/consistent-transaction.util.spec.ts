import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { runConsistentTransaction } from './consistent-transaction.util';

describe('runConsistentTransaction', () => {
  const conflict = () =>
    new Prisma.PrismaClientKnownRequestError('Deadlock', {
      code: 'P2034',
      clientVersion: '7',
    });

  it('retries the entire callback with a fresh transaction after P2034', async () => {
    const first = { attempt: 1 };
    const second = { attempt: 2 };
    const callback = jest
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce('ok');
    const $transaction = jest
      .fn()
      .mockImplementationOnce((work: (tx: unknown) => Promise<unknown>) =>
        work(first),
      )
      .mockImplementationOnce((work: (tx: unknown) => Promise<unknown>) =>
        work(second),
      );
    await expect(
      runConsistentTransaction(
        { $transaction } as unknown as PrismaService,
        ['user:1'],
        callback,
      ),
    ).resolves.toBe('ok');
    expect(callback.mock.calls).toEqual([[first], [second]]);
    expect($transaction).toHaveBeenCalledWith(callback, {
      isolationLevel: 'Serializable',
    });
  });

  it('stops after three conflicts', async () => {
    const $transaction = jest.fn().mockRejectedValue(conflict());
    await expect(
      runConsistentTransaction(
        { $transaction } as unknown as PrismaService,
        ['user:1'],
        jest.fn(),
      ),
    ).rejects.toThrow(ConflictException);
    expect($transaction).toHaveBeenCalledTimes(3);
  });

  it('accepts a bounded latency budget without changing isolation', async () => {
    const $transaction = jest.fn().mockResolvedValue('saved');
    const work = jest.fn();
    await expect(
      runConsistentTransaction(
        { $transaction } as unknown as PrismaService,
        ['user:1'],
        work,
        { maxWait: 10_000, timeout: 30_000 },
      ),
    ).resolves.toBe('saved');
    expect($transaction).toHaveBeenCalledWith(work, {
      isolationLevel: 'Serializable',
      maxWait: 10_000,
      timeout: 30_000,
    });
  });

  it.each([
    new ConflictException('Handoff required'),
    new Error('Database unavailable'),
    new Prisma.PrismaClientKnownRequestError('Transaction expired', {
      code: 'P2028',
      clientVersion: '7',
    }),
    new Prisma.PrismaClientKnownRequestError('Duplicate', {
      code: 'P2002',
      clientVersion: '7',
    }),
  ])('does not retry unrelated errors: %s', async (error) => {
    const $transaction = jest.fn().mockRejectedValue(error);
    await expect(
      runConsistentTransaction(
        { $transaction } as unknown as PrismaService,
        ['user:1'],
        jest.fn(),
      ),
    ).rejects.toBe(error);
    expect($transaction).toHaveBeenCalledTimes(1);
  });
});

describe('TiDB transaction policy', () => {
  function harness() {
    const transactionGuard = {
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const $transaction = jest
      .fn()
      .mockImplementation((work: (tx: unknown) => Promise<unknown>) =>
        work({ transactionGuard }),
      );
    const prisma = { isTiDB: true, $transaction } as unknown as PrismaService;
    return { transactionGuard, $transaction, prisma };
  }

  it('takes a read snapshot without guard writes or Serializable', async () => {
    const { prisma, transactionGuard, $transaction } = harness();
    const read = jest.fn().mockResolvedValue('result');
    await expect(runConsistentTransaction(prisma, 'read', read)).resolves.toBe(
      'result',
    );
    expect($transaction).toHaveBeenCalledWith(read, {
      isolationLevel: 'RepeatableRead',
    });
    expect(transactionGuard.findMany).not.toHaveBeenCalled();
    expect(transactionGuard.createMany).not.toHaveBeenCalled();
    expect(transactionGuard.updateMany).not.toHaveBeenCalled();
  });

  it('discards a lost first insert before doing work and claims the winner revision on retry', async () => {
    const { prisma, transactionGuard, $transaction } = harness();
    transactionGuard.createMany.mockResolvedValueOnce({ count: 0 });
    transactionGuard.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ scope: 'user:7', revision: 1n }]);
    const work = jest.fn().mockResolvedValue('ok');
    await expect(
      runConsistentTransaction(prisma, ['user:7'], work, {
        attempts: 2,
        timeout: 30000,
      }),
    ).resolves.toBe('ok');
    expect(work).toHaveBeenCalledTimes(1);
    expect($transaction).toHaveBeenCalledTimes(2);
    expect($transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
      timeout: 30000,
    });
    expect(transactionGuard.updateMany).toHaveBeenCalledWith({
      where: { OR: [{ scope: 'user:7', revision: 1n }] },
      data: { revision: { increment: 1 } },
    });
  });

  it('aborts partial claims for a batch, deduplicates keys and bounds retries', async () => {
    const { prisma, transactionGuard, $transaction } = harness();
    transactionGuard.findMany.mockResolvedValue([
      { scope: 'ticket:1', revision: 5n },
      { scope: 'ticket:2', revision: 3n },
    ]);
    const work = jest.fn();
    await expect(
      runConsistentTransaction(
        prisma,
        ['ticket:2', 'ticket:1', 'ticket:2'],
        work,
        { attempts: 2 },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transactionGuard.findMany).toHaveBeenCalledWith({
      where: { scope: { in: ['ticket:1', 'ticket:2'] } },
      orderBy: { scope: 'asc' },
    });
    expect($transaction).toHaveBeenCalledTimes(2);
    expect(work).not.toHaveBeenCalled();
  });

  it.each(['9007', '1213'])(
    'retries confirmed adapter conflict %s',
    async (originalCode) => {
      const { prisma, $transaction } = harness();
      $transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Conflict', {
          code: 'P2039',
          clientVersion: '7',
          meta: { driverAdapterError: { cause: { originalCode } } },
        }),
      );
      await expect(
        runConsistentTransaction(
          prisma,
          ['leave:7'],
          jest.fn().mockResolvedValue('ok'),
        ),
      ).resolves.toBe('ok');
      expect($transaction).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['8048', '2013', undefined])(
    'never retries unknown or non-conflict adapter error %s',
    async (originalCode) => {
      const { prisma, $transaction } = harness();
      const error = new Prisma.PrismaClientKnownRequestError('Driver failure', {
        code: 'P2039',
        clientVersion: '7',
        meta: { driverAdapterError: { cause: { originalCode } } },
      });
      $transaction.mockRejectedValue(error);
      await expect(
        runConsistentTransaction(prisma, ['user:7'], jest.fn()),
      ).rejects.toBe(error);
      expect($transaction).toHaveBeenCalledTimes(1);
    },
  );
});
