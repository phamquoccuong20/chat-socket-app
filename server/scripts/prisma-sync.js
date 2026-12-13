/**
 * Tự động đồng bộ Prisma Client theo DATABASE_URL hiện tại:
 * - Local:      DATABASE_URL="sqlserver://..."  -> tạo schema.generated.prisma (provider = "sqlserver") & prisma generate
 * - Production: DATABASE_URL="postgresql://..." -> dùng trực tiếp schema.prisma (provider = "postgresql") & prisma generate
 *
 * File prisma/schema.prisma gốc luôn giữ nguyên provider = "postgresql" để tránh xung đột git khi deploy.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const serverDir = path.resolve(__dirname, '..');
const prismaDir = path.join(serverDir, 'prisma');
const baseSchemaPath = path.join(prismaDir, 'schema.prisma');
const generatedSchemaPath = path.join(prismaDir, 'schema.generated.prisma');
const envPath = path.join(serverDir, '.env');
const hashFilePath = path.join(serverDir, 'node_modules', '.prisma', 'client', '.sync-hash');

function readDatabaseUrlFromEnvFile() {
  if (!fs.existsSync(envPath)) return '';
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^DATABASE_URL\s*=\s*(.+)$/);
    if (match) {
      let val = match[1].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      return val;
    }
  }
  return '';
}

function detectProvider(dbUrl) {
  const explicit = (process.env.DATABASE_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'sqlserver' || explicit === 'postgresql') {
    return explicit;
  }
  const url = (dbUrl || '').trim().toLowerCase();
  if (url.startsWith('sqlserver://')) return 'sqlserver';
  if (url.startsWith('postgresql://') || url.startsWith('postgres://')) return 'postgresql';
  return 'postgresql';
}

function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const shouldPush = args.includes('--push');

  const dbUrl = process.env.DATABASE_URL || readDatabaseUrlFromEnvFile();
  const provider = detectProvider(dbUrl);
  const baseSchema = fs.readFileSync(baseSchemaPath, 'utf8');

  let activeSchemaPath = baseSchemaPath;
  if (provider === 'sqlserver') {
    const sqlServerSchema = baseSchema.replace(
      /provider\s*=\s*"postgresql"/,
      'provider = "sqlserver"',
    );
    fs.writeFileSync(generatedSchemaPath, sqlServerSchema, 'utf8');
    activeSchemaPath = generatedSchemaPath;
  } else if (fs.existsSync(generatedSchemaPath)) {
    try {
      fs.unlinkSync(generatedSchemaPath);
    } catch {}
  }

  const desiredHash = crypto
    .createHash('sha256')
    .update(`${provider}::${baseSchema}`)
    .digest('hex');

  const currentHash = fs.existsSync(hashFilePath)
    ? fs.readFileSync(hashFilePath, 'utf8').trim()
    : '';

  // Kiểm tra thực tế inlineSchema trong index.js của Prisma Client để tránh lệch cache khi generate bị gián đoạn
  const clientIndexPath = path.join(serverDir, 'node_modules', '.prisma', 'client', 'index.js');
  const actualIndexMatches =
    fs.existsSync(clientIndexPath) &&
    fs.readFileSync(clientIndexPath, 'utf8').includes(`provider = \\"${provider}\\"`);

  if (force || currentHash !== desiredHash || !actualIndexMatches) {
    // Xóa cache cũ trước khi generate để nếu có lỗi giữa chừng thì lần sau luôn tự chạy lại
    if (fs.existsSync(hashFilePath)) {
      try {
        fs.unlinkSync(hashFilePath);
      } catch {}
    }
    console.log(`[Prisma Sync] Detected provider="${provider}". Generating Prisma Client...`);
    execSync(`npx prisma generate --schema="${activeSchemaPath}"`, {
      cwd: serverDir,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_URL: dbUrl || process.env.DATABASE_URL },
    });
    fs.mkdirSync(path.dirname(hashFilePath), { recursive: true });
    fs.writeFileSync(hashFilePath, desiredHash, 'utf8');
    console.log(`[Prisma Sync] Prisma Client synced for "${provider}".`);
  } else {
    console.log(`[Prisma Sync] Up to date (provider="${provider}").`);
  }

  if (shouldPush) {
    console.log(`[Prisma Sync] Pushing schema to "${provider}" database...`);
    execSync(`npx prisma db push --schema="${activeSchemaPath}"`, {
      cwd: serverDir,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_URL: dbUrl || process.env.DATABASE_URL },
    });
  }
}

main();
