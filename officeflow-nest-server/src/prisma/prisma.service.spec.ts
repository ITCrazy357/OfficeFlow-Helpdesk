import { PrismaService } from './prisma.service';
import { ConfigService } from '@nestjs/config';
import { describe, expect, it, beforeEach } from '@jest/globals';
describe('Prisma startup readiness', () => {
  let service: PrismaService;
  let connectSpy: jest.SpyInstance<Promise<void>, []>;
  let disconnectSpy: jest.SpyInstance<Promise<void>, []>;
  let outboxReadSpy: jest.SpyInstance;
  let notificationReadSpy: jest.SpyInstance;
  let slaAlertReadSpy: jest.SpyInstance;

  beforeEach(() => {
    const config = new ConfigService({
      DATABASE_URL: 'mysql://test:test@localhost:3306/test',
    });
    service = new PrismaService(config);
    jest.spyOn(service.transactionGuard, 'findFirst').mockResolvedValue(null);
    connectSpy = jest.spyOn(service, '$connect').mockResolvedValue(undefined);
    disconnectSpy = jest
      .spyOn(service, '$disconnect')
      .mockResolvedValue(undefined);
    outboxReadSpy = jest
      .spyOn(service.outboxEvent, 'findFirst')
      .mockResolvedValue(null);
    notificationReadSpy = jest
      .spyOn(service.notification, 'findFirst')
      .mockResolvedValue(null);
    jest.spyOn(service.emailDelivery, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.ticket, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.slaPolicy, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.asset, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.assetMaintenance, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.leaveRequest, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.leaveDay, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.leaveEntitlement, 'findFirst').mockResolvedValue(null);
    jest.spyOn(service.ticketFeedback, 'findFirst').mockResolvedValue(null);
    jest
      .spyOn(service.assetWarrantyReminder, 'findFirst')
      .mockResolvedValue(null);
    slaAlertReadSpy = jest
      .spyOn(service.slaAlert, 'findFirst')
      .mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('requires a successful database query before becoming ready', async () => {
    const querySpy = jest
      .spyOn(service, '$queryRaw')
      .mockResolvedValue([{ ok: 1 }]);

    await service.onModuleInit();

    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(querySpy).toHaveBeenCalledWith(['SELECT VERSION() AS version']);
    expect(service.isTiDB).toBe(false);
    expect(outboxReadSpy).toHaveBeenCalledTimes(1);
    expect(notificationReadSpy).toHaveBeenCalledTimes(1);
    expect(slaAlertReadSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).not.toHaveBeenCalled();
  });

  it('recognizes TiDB behind a private endpoint before accepting traffic', async () => {
    jest
      .spyOn(service, '$queryRaw')
      .mockResolvedValue([{ version: '8.0.11-TiDB-v8.5.3' }]);
    await service.onModuleInit();
    expect(service.isTiDB).toBe(true);
  });

  it('fails startup and closes the pool when the SLA schema is unavailable', async () => {
    jest.spyOn(service, '$queryRaw').mockResolvedValue([{ ok: 1 }]);
    const error = new Error('SLA schema unavailable');
    slaAlertReadSpy.mockRejectedValue(error);

    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('fails startup and closes the pool when email delivery receipts are unavailable', async () => {
    jest.spyOn(service, '$queryRaw').mockResolvedValue([{ ok: 1 }]);
    const error = new Error('Email receipt schema unavailable');
    jest.spyOn(service.emailDelivery, 'findFirst').mockRejectedValue(error);
    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('fails startup and closes the pool when the asset care schema is unavailable', async () => {
    jest.spyOn(service, '$queryRaw').mockResolvedValue([{ ok: 1 }]);
    const error = new Error('Asset care schema unavailable');
    jest.spyOn(service.assetMaintenance, 'findFirst').mockRejectedValue(error);
    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('fails startup and closes the pool when connect succeeds but queries fail', async () => {
    const error = new Error('Connection timeout');
    jest.spyOn(service, '$queryRaw').mockRejectedValue(error);

    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('closes the pool and fails startup when the outbox schema check fails', async () => {
    jest.spyOn(service, '$queryRaw').mockResolvedValue([{ ok: 1 }]);
    const error = new Error('Schema unavailable');
    outboxReadSpy.mockRejectedValue(error);
    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(notificationReadSpy).not.toHaveBeenCalled();
  });

  it('preserves the connection error even if pool cleanup fails', async () => {
    const error = new Error('Connection timeout');
    connectSpy.mockRejectedValue(error);
    const querySpy = jest.spyOn(service, '$queryRaw');
    disconnectSpy.mockRejectedValue(new Error('Cleanup failed'));

    await expect(service.onModuleInit()).rejects.toBe(error);
    expect(querySpy).not.toHaveBeenCalled();
  });
});
