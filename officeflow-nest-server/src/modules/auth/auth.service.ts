import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Prisma, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { PrismaService } from '../../prisma/prisma.service';
import { runConsistentTransaction } from '../../common/database/consistent-transaction.util';
import { LoginDto } from './dto/login.dto';
import { REFRESH_TOKEN_TTL_MS } from './auth-cookie';

type RequestMetadata = {
  ipAddress?: string;
  userAgent?: string;
};

type SessionUser = {
  id: number;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  isLocked: boolean;
  mustChangePassword: boolean;
};

class RefreshTokenRaceError extends Error {}

const DUMMY_PASSWORD_HASH =
  '$2b$10$wMxyAWyEicp9orrrzO4aHOOTQ30632.PdBZxO1D2f69A4lBikKabK';

function generateRefreshToken() {
  return randomBytes(32).toString('base64url');
}

function hashRefreshToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  private signAccessToken(user: Pick<SessionUser, 'id' | 'role'>, sid: string) {
    return this.jwtService.sign({
      sub: user.id,
      sid,
      role: user.role,
    });
  }

  private async createRefreshSession(
    transaction: Prisma.TransactionClient,
    userId: number,
    metadata: RequestMetadata,
  ) {
    const token = generateRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    const id = randomUUID();

    await transaction.refreshToken.create({
      data: {
        id,
        tokenHash: hashRefreshToken(token),
        familyId: randomUUID(),
        userId,
        expiresAt,
        ipAddress: metadata.ipAddress,
        userAgent: metadata.userAgent,
      },
    });

    return { id, token, expiresAt };
  }

  async login(loginDto: LoginDto, metadata: RequestMetadata = {}) {
    const user = await this.prisma.user.findUnique({
      where: {
        email: loginDto.email,
      },
    });

    const passwordMatch = await bcrypt.compare(
      loginDto.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );

    if (!user || !passwordMatch || !user.isActive || user.isLocked) {
      throw new UnauthorizedException('Invalid email or password');
    }

    // Password verification is expensive, so keep it outside the transaction.
    // The user guard orders session creation against password/account
    // changes, whose transactions also revoke all existing sessions.
    const { session, currentUser } = await runConsistentTransaction(
      this.prisma,
      [`user:${user.id}`],
      async (transaction) => {
        const currentUser = await transaction.user.findUnique({
          where: { id: user.id },
        });

        if (
          !currentUser ||
          currentUser.passwordHash !== user.passwordHash ||
          currentUser.email !== user.email ||
          !currentUser.isActive ||
          currentUser.isLocked
        ) {
          throw new UnauthorizedException('Invalid email or password');
        }

        const session = await this.createRefreshSession(
          transaction,
          currentUser.id,
          metadata,
        );
        return { session, currentUser };
      },
    );
    const accessToken = this.signAccessToken(currentUser, session.id);

    return {
      accessToken,
      refreshToken: session.token,
      refreshTokenExpiresAt: session.expiresAt,
      user: {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        role: currentUser.role,
        isActive: currentUser.isActive,
        isLocked: currentUser.isLocked,
        mustChangePassword: currentUser.mustChangePassword,
      },
    };
  }

  async refresh(refreshToken: string, metadata: RequestMetadata = {}) {
    const tokenHash = hashRefreshToken(refreshToken);
    const currentToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            isActive: true,
            isLocked: true,
            mustChangePassword: true,
          },
        },
      },
    });

    if (!currentToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (currentToken.usedAt || currentToken.revokedAt) {
      await this.revokeTokenFamily(currentToken.familyId, currentToken.userId);
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    const now = new Date();

    if (
      currentToken.expiresAt <= now ||
      !currentToken.user.isActive ||
      currentToken.user.isLocked
    ) {
      await this.revokeTokenFamily(currentToken.familyId, currentToken.userId);
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const nextToken = generateRefreshToken();
    const nextTokenId = randomUUID();

    try {
      const activeUser = await runConsistentTransaction(
        this.prisma,
        [`user:${currentToken.userId}`],
        async (transaction) => {
          const activeUser = await transaction.user.findUnique({
            where: { id: currentToken.userId },
            select: { id: true, role: true, isActive: true, isLocked: true },
          });
          if (!activeUser?.isActive || activeUser.isLocked)
            throw new RefreshTokenRaceError();
          const rotatedAt = new Date();
          const claimedToken = await transaction.refreshToken.updateMany({
            where: {
              id: currentToken.id,
              tokenHash,
              usedAt: null,
              revokedAt: null,
              expiresAt: { gt: rotatedAt },
            },
            data: {
              usedAt: rotatedAt,
              revokedAt: rotatedAt,
              replacedById: nextTokenId,
            },
          });

          if (claimedToken.count !== 1) {
            throw new RefreshTokenRaceError();
          }

          await transaction.refreshToken.create({
            data: {
              id: nextTokenId,
              tokenHash: hashRefreshToken(nextToken),
              familyId: currentToken.familyId,
              userId: currentToken.userId,
              expiresAt: currentToken.expiresAt,
              ipAddress: metadata.ipAddress,
              userAgent: metadata.userAgent,
            },
          });
          return activeUser;
        },
      );
      return {
        accessToken: this.signAccessToken(activeUser, nextTokenId),
        refreshToken: nextToken,
        refreshTokenExpiresAt: currentToken.expiresAt,
      };
    } catch (error) {
      if (error instanceof RefreshTokenRaceError) {
        await this.revokeTokenFamily(
          currentToken.familyId,
          currentToken.userId,
        );
        throw new UnauthorizedException('Refresh token reuse detected');
      }

      throw error;
    }
  }

  private async revokeTokenFamily(familyId: string, userId: number) {
    await runConsistentTransaction(this.prisma, [`user:${userId}`], (tx) =>
      tx.refreshToken.updateMany({
        where: {
          familyId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      }),
    );
  }

  async logout(refreshToken: string | null) {
    if (!refreshToken) {
      return;
    }

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(refreshToken) },
      select: { familyId: true, userId: true },
    });

    if (storedToken) {
      await this.revokeTokenFamily(storedToken.familyId, storedToken.userId);
    }
  }

  async logoutAll(userId: number) {
    await runConsistentTransaction(this.prisma, [`user:${userId}`], (tx) =>
      tx.refreshToken.updateMany({
        where: {
          userId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      }),
    );
  }

  async getMe(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        isLocked: true,
        mustChangePassword: true,
        department: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }
}
