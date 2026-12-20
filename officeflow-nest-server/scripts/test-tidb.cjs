// Run only against our own disposable loopback container. Never load .env.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const bcrypt = require('bcrypt');
const mariadb = require('mariadb');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { AuthService } = require('../dist/modules/auth/auth.service');
const {
  AuditLogsService,
} = require('../dist/modules/audit-logs/audit-logs.service');
const {
  LeaveRequestService,
} = require('../dist/modules/leave-requests/leave-requests.service');
const {
  LeavePlanningService,
} = require('../dist/modules/leave-requests/leave-planning.service');
const { SlaPolicyService } = require('../dist/modules/sla/sla-policy.service');
const { OutboxService } = require('../dist/platform/outbox/outbox.service');
const {
  runConsistentTransaction,
} = require('../dist/common/database/consistent-transaction.util');

const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'pipe',
    timeout: 120000,
  }).trim();
let stage = 'start';
async function setup(port) {
  let connection;
  for (let i = 0; i < 60; i++) {
    try {
      connection = await mariadb.createConnection({
        host: '127.0.0.1',
        user: 'root',
        port,
        connectTimeout: 1500,
      });
      break;
    } catch {
      await delay(500);
    }
  }
  assert.ok(connection);
  try {
    assert.match(
      (await connection.query('SELECT VERSION() AS v'))[0].v,
      /TiDB/i,
    );
    await connection.query('CREATE DATABASE officeflow_test');
    await connection.query('USE officeflow_test');
    await connection.query(
      readFileSync(
        'src/prisma/migrations/20261220120000_add_transaction_guards/migration.sql',
        'utf8',
      ),
    );
  } finally {
    await connection.end();
  }
  const url = `mysql://root@127.0.0.1:${port}/officeflow_test`;
  stage = 'schema';
  // Build the other tables from the current schema, without seeding or resetting.
  execFileSync(
    process.execPath,
    ['node_modules/prisma/build/index.js', 'db', 'push'],
    {
      env: {
        ...process.env,
        DATABASE_URL: url,
        DATABASE_SSL_CA_PATH: '',
        NODE_ENV: 'test',
      },
      stdio: 'pipe',
      windowsHide: true,
      timeout: 120000,
    },
  );
  return new PrismaService({ getOrThrow: () => url, get: () => undefined });
}

async function check(db) {
  stage = 'readiness';
  await db.onModuleInit();
  assert.equal(db.isTiDB, true);
  stage = 'login';
  const password = randomUUID();
  const passwordHash = await bcrypt.hash(password, 4);
  const manager = await db.user.create({
    data: {
      name: 'Manager',
      email: 'manager@example.invalid',
      role: 'MANAGER',
      passwordHash,
    },
  });
  const user = await db.user.create({
    data: {
      name: 'Requester',
      email: 'request@example.invalid',
      managerId: manager.id,
      passwordHash,
    },
  });
  const auth = new AuthService(db, { sign: () => randomUUID() });
  const session = await auth.login({ email: user.email, password });
  assert.equal(session.user.id, user.id);
  const rotated = await Promise.allSettled([
    auth.refresh(session.refreshToken),
    auth.refresh(session.refreshToken),
  ]);
  assert.equal(rotated.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    rotated.find((r) => r.status === 'rejected').reason.getStatus(),
    401,
  );
  assert.equal(await db.refreshToken.count({ where: { revokedAt: null } }), 0);
  console.log('TiDB login and concurrent refresh passed');

  stage = 'leave';
  const audit = new AuditLogsService(db);
  const planning = new LeavePlanningService(
    db,
    new SlaPolicyService(db, audit),
    audit,
  );
  const leave = new LeaveRequestService(
    db,
    audit,
    new OutboxService(),
    planning,
  );
  const year = new Date().getUTCFullYear() + 1;
  await db.leaveEntitlement.create({
    data: { userId: user.id, year, halfDays: 2 },
  });
  const request = (day) =>
    leave.create(
      { startDate: day, endDate: day, reason: 'Time off' },
      { userId: user.id, role: user.role },
    );
  const monday = new Date(Date.UTC(year, 4, 8));
  monday.setUTCDate(8 + ((8 - monday.getUTCDay()) % 7));
  const days = [0, 1].map((offset) =>
    new Date(monday.getTime() + 86400000 * offset).toISOString().slice(0, 10),
  );
  const requests = await Promise.allSettled(days.map(request));
  assert.equal(requests.filter((r) => r.status === 'fulfilled').length, 1);
  const failure = requests.find((r) => r.status === 'rejected').reason;
  assert.equal(failure.getStatus(), 409);
  assert.match(failure.message, /Insufficient annual leave/);
  assert.equal(await db.leaveRequest.count(), 1);
  assert.equal(await db.outboxEvent.count(), 1);
  assert.equal(await db.auditLog.count(), 1);
  console.log('TiDB competing leave requests and atomic outbox passed');

  stage = 'login racing account lock';
  // Simulate a second instance locking the account after credential checking
  // and after the login snapshot has been taken, before its guard claim.
  let loginAttempts = 0;
  const racingLogin = new AuthService(
    {
      user: db.user,
      isTiDB: db.isTiDB,
      $transaction: (work, options) =>
        db.$transaction(async (tx) => {
          if (++loginAttempts === 1) {
            const where = { id: user.id };
            await tx.user.findUniqueOrThrow({ where });
            await runConsistentTransaction(db, [`user:${user.id}`], (writer) =>
              writer.user.update({ where, data: { isLocked: true } }),
            );
          }
          return work(tx);
        }, options),
    },
    { sign: () => assert.fail('Blocked login signed a session') },
  );
  await assert.rejects(
    racingLogin.login({ email: user.email, password }),
    (error) => error.getStatus?.() === 401,
  );
  assert.equal(loginAttempts, 2);
  assert.equal(await db.refreshToken.count({ where: { revokedAt: null } }), 0);
  console.log('TiDB concurrent account lock blocked login');

  stage = 'rollback';
  const scope = 'ticket:100';
  await assert.rejects(
    runConsistentTransaction(db, [scope], async () => {
      throw new Error('abort');
    }),
    /abort/,
  );
  assert.equal(await db.transactionGuard.count({ where: { scope } }), 0);
  console.log('TiDB guard rollback passed');

  // Force another connection to commit after the first snapshot was taken.
  // Exercise both lazy insertion and an existing guard with a stale revision.
  for (const existing of [false, true]) {
    stage = existing ? 'stale revision' : 'first writer';
    let attempts = 0;
    let executions = 0;
    const interleaved = {
      isTiDB: db.isTiDB,
      $transaction: (work, options) =>
        db.$transaction(async (tx) => {
          if (++attempts === 1) {
            await tx.transactionGuard.findUnique({ where: { scope } });
            await runConsistentTransaction(db, [scope], async () => {});
          }
          return work(tx);
        }, options),
    };
    await runConsistentTransaction(interleaved, [scope], async () => {
      executions++;
    });
    assert.equal(attempts, 2);
    assert.equal(executions, 1);
    const guard = await db.transactionGuard.findUniqueOrThrow({
      where: { scope },
    });
    assert.equal(guard.revision, existing ? 4n : 2n);
  }
  console.log('TiDB stale snapshots retried before business writes');
}

async function main() {
  const id = docker(
    'run',
    '-d',
    '--rm',
    '-p',
    '127.0.0.1::4000',
    'pingcap/tidb:v8.5.3',
    '--store=unistore',
    '--path=/tmp/officeflow-test',
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  try {
    stage = 'connect';
    const endpoint = docker('port', id, '4000/tcp');
    assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
    const db = await setup(Number(endpoint.split(':')[1]));
    try {
      await check(db);
    } finally {
      await db.$disconnect();
    }
  } finally {
    docker('stop', '-t', '5', id);
  }
}
main().catch((error) => {
  const code = String(error.code ?? '');
  console.error(
    'TiDB test failed at',
    stage,
    /^(P\d{4}|ERR_ASSERTION)$/.test(code) ? code : '',
  );
  process.exitCode = 1;
});
