import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
    const isSqlServer = (process.env.DATABASE_URL || '').trim().toLowerCase().startsWith('sqlserver://');
    console.log(
      isSqlServer
        ? '✅ Connected to SQL Server (Local) via Prisma'
        : '✅ Connected to PostgreSQL (Production) via Prisma',
    );

    // Tự động bổ sung các cột E2EE & reactions tương thích cả SQL Server (local) lẫn PostgreSQL (production)
    const alterStatements = isSqlServer
      ? [
          `IF COL_LENGTH('users', 'publicKey') IS NULL ALTER TABLE [users] ADD [publicKey] NVARCHAR(MAX) NULL`,
          `IF COL_LENGTH('users', 'encryptedPrivateKey') IS NULL ALTER TABLE [users] ADD [encryptedPrivateKey] NVARCHAR(MAX) NULL`,
          `IF COL_LENGTH('users', 'keySalt') IS NULL ALTER TABLE [users] ADD [keySalt] NVARCHAR(MAX) NULL`,
          `IF COL_LENGTH('rooms', 'keyVersion') IS NULL ALTER TABLE [rooms] ADD [keyVersion] INT NOT NULL CONSTRAINT DF_rooms_keyVersion DEFAULT 1`,
          `IF COL_LENGTH('room_members', 'encryptedGroupKeys') IS NULL ALTER TABLE [room_members] ADD [encryptedGroupKeys] NVARCHAR(MAX) NULL DEFAULT '{}'`,
          `IF COL_LENGTH('messages', 'reactions') IS NULL ALTER TABLE [messages] ADD [reactions] NVARCHAR(MAX) NULL DEFAULT '{}'`,
        ]
      : [
          `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "publicKey" TEXT`,
          `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "encryptedPrivateKey" TEXT`,
          `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "keySalt" TEXT`,
          `ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "keyVersion" INTEGER NOT NULL DEFAULT 1`,
          `ALTER TABLE "room_members" ADD COLUMN IF NOT EXISTS "encryptedGroupKeys" TEXT DEFAULT '{}'`,
          `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "reactions" TEXT DEFAULT '{}'`,
        ];

    for (const sql of alterStatements) {
      try {
        await this.$executeRawUnsafe(sql);
      } catch (err: any) {
        console.log('[DB] Note: Could not auto-alter column:', err.message);
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

