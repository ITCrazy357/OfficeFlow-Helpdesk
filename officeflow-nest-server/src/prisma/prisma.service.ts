import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { getDatabaseAdapterConfig, isTiDBCloud } from './database.config';
import { assertDatabaseSchemaReady } from './schema-readiness';
import { ConfigService } from '@nestjs/config';

@Injectable()
//Được đánh dấu là Injectable để có thể được sử dụng trong các lớp khác trong NestJS.
//Được quản lý bởi hệ thống Dependency Injection của NestJS.
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private tidb: boolean;

  get isTiDB(): boolean {
    return this.tidb;
  }

  constructor(config: ConfigService) {
    const databaseUrl = config.getOrThrow<string>('DATABASE_URL');
    super({
      adapter: new PrismaMariaDb(
        getDatabaseAdapterConfig(
          databaseUrl,
          config.get<string>('DATABASE_SSL_CA_PATH'),
        ),
      ),
    });
    this.tidb = isTiDBCloud(new URL(databaseUrl));
  }

  async onModuleInit() {
    try {
      await this.$connect();
      await this.assertReady();
    } catch (error) {
      await this.$disconnect().catch(() => undefined);
      throw error;
    }
  }

  async assertReady(): Promise<void> {
    // A connection alone does not prove that this release's schema is present.
    const [server] = await this.$queryRaw<
      { version: string }[]
    >`SELECT VERSION() AS version`;
    // Self-hosted TiDB and private endpoints need the same transaction policy.
    if (/\btidb\b/i.test(server?.version)) this.tidb = true;
    await assertDatabaseSchemaReady(this);
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
