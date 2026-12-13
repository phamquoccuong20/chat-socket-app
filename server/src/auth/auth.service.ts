import { Injectable, BadRequestException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcryptjs';
import { signJwt } from './jwt.util';

@Injectable()
export class AuthService {
  constructor(private prisma: PrismaService) {}

  // Kiểm tra độ phức tạp của mật khẩu
  validatePasswordComplexity(password: string): void {
    if (!password || password.length < 6) {
      throw new BadRequestException('Mật khẩu phải có ít nhất 6 ký tự!');
    }
    if (!/[a-z]/.test(password)) {
      throw new BadRequestException('Mật khẩu phải chứa ít nhất 1 chữ thường (a-z)!');
    }
    if (!/[A-Z]/.test(password)) {
      throw new BadRequestException('Mật khẩu phải chứa ít nhất 1 chữ hoa (A-Z)!');
    }
    if (!/[^a-zA-Z0-9]/.test(password)) {
      throw new BadRequestException('Mật khẩu phải chứa ít nhất 1 ký tự đặc biệt (ví dụ: !@#$%^&*...)!');
    }
  }

  // Đăng ký tài khoản mới (bắt buộc số điện thoại và mỗi số điện thoại chỉ được 1 tài khoản duy nhất)
  async register(
    username: string,
    displayName: string,
    password: string,
    phone?: string,
    e2eeKeys?: {
      publicKey?: string;
      encryptedPrivateKey?: string;
      keySalt?: string;
    },
  ) {
    const cleanUsername = username.trim().toLowerCase();
    const rawPhone = (phone || '').trim().replace(/\s+/g, '');

    // 1. Bắt buộc phải có số điện thoại
    if (!rawPhone) {
      throw new BadRequestException('Vui lòng nhập số điện thoại! Mỗi số điện thoại chỉ được đăng ký 1 tài khoản.');
    }

    // 2. Kiểm tra định dạng số điện thoại Việt Nam
    const phoneRegex = /^(0|84|\+84)(3|5|7|8|9)[0-9]{8}$/;
    if (!phoneRegex.test(rawPhone)) {
      throw new BadRequestException('Số điện thoại không hợp lệ! Vui lòng nhập đúng số điện thoại (ví dụ: 0912345678).');
    }

    // 3. Chuẩn hóa số điện thoại về định dạng 0xxxxxxxxx để tránh trùng lặp giữa 84 và 0
    let cleanPhone = rawPhone;
    if (cleanPhone.startsWith('+84')) {
      cleanPhone = '0' + cleanPhone.slice(3);
    } else if (cleanPhone.startsWith('84') && cleanPhone.length === 11) {
      cleanPhone = '0' + cleanPhone.slice(2);
    }
    
    // 4. Kiểm tra độ phức tạp mật khẩu
    this.validatePasswordComplexity(password);

    // 5. Kiểm tra tên đăng nhập đã tồn tại chưa
    const existingUser = await this.prisma.user.findUnique({
      where: { username: cleanUsername },
    });

    if (existingUser) {
      throw new BadRequestException('Tên đăng nhập này đã được sử dụng!');
    }

    // 6. Kiểm tra số điện thoại đã tồn tại chưa (Ràng buộc: 1 SĐT chỉ 1 tài khoản)
    const existingPhone = await this.prisma.user.findFirst({
      where: {
        OR: [
          { phone: cleanPhone },
          { phone: rawPhone },
        ],
      },
    });

    if (existingPhone) {
      throw new BadRequestException('Số điện thoại này đã được đăng ký cho tài khoản khác! Mỗi số điện thoại chỉ được tạo 1 tài khoản duy nhất.');
    }

    // Mã hóa mật khẩu bảo mật bằng bcrypt
    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await this.prisma.user.create({
      data: {
        username: cleanUsername,
        displayName: displayName.trim() || cleanUsername,
        phone: cleanPhone,
        password: hashedPassword,
        publicKey: e2eeKeys?.publicKey || null,
        encryptedPrivateKey: e2eeKeys?.encryptedPrivateKey || null,
        keySalt: e2eeKeys?.keySalt || null,
      },
    });

    const token = signJwt({
      sub: user.id,
      username: user.username,
      displayName: user.displayName,
    });

    return {
      success: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        publicKey: user.publicKey,
        encryptedPrivateKey: user.encryptedPrivateKey,
        keySalt: user.keySalt,
      },
    };
  }

  // Đăng nhập bằng Tên đăng nhập HOẶC Số điện thoại
  async login(account: string, password: string) {
    const cleanAccount = account.trim();

    // Chuẩn hóa số điện thoại nếu người dùng nhập dạng +84 hoặc 84
    let normalizedPhone = cleanAccount.replace(/\s+/g, '');
    if (normalizedPhone.startsWith('+84')) {
      normalizedPhone = '0' + normalizedPhone.slice(3);
    } else if (normalizedPhone.startsWith('84') && normalizedPhone.length === 11) {
      normalizedPhone = '0' + normalizedPhone.slice(2);
    }

    // Tìm kiếm bằng username hoặc phone
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { username: cleanAccount.toLowerCase() },
          { phone: cleanAccount },
          { phone: normalizedPhone },
        ],
      },
    });

    if (!user || !user.password) {
      throw new UnauthorizedException('Tên đăng nhập / Số điện thoại hoặc mật khẩu không đúng!');
    }

    // So sánh mật khẩu
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Tên đăng nhập / Số điện thoại hoặc mật khẩu không đúng!');
    }

    const token = signJwt({
      sub: user.id,
      username: user.username,
      displayName: user.displayName,
    });

    return {
      success: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        publicKey: user.publicKey,
        encryptedPrivateKey: user.encryptedPrivateKey,
        keySalt: user.keySalt,
      },
    };
  }

  // Lưu cặp khóa E2EE (Public Key + Encrypted Private Key Backup) cho tài khoản
  async saveE2eeKeys(
    username: string,
    publicKey: string,
    encryptedPrivateKey: string,
    keySalt: string,
  ) {
    const cleanUsername = username.trim().toLowerCase();
    if (!publicKey || !encryptedPrivateKey || !keySalt) {
      throw new BadRequestException('Thiếu dữ liệu khóa mã hóa đầu cuối!');
    }

    const user = await this.prisma.user.update({
      where: { username: cleanUsername },
      data: {
        publicKey,
        encryptedPrivateKey,
        keySalt,
      },
    });

    return {
      success: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        publicKey: user.publicKey,
        encryptedPrivateKey: user.encryptedPrivateKey,
        keySalt: user.keySalt,
      },
    };
  }

  // Lấy Public Key của một người dùng bất kỳ để thiết lập phiên E2EE
  async getPublicKey(identifier: string) {
    if (!identifier) return null;
    const cleanId = identifier.trim();
    return this.prisma.user.findFirst({
      where: {
        OR: [
          { username: cleanId.toLowerCase() },
          { id: cleanId },
          { displayName: cleanId },
        ],
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        publicKey: true,
      },
    });
  }

  // Lấy danh sách Public Key của nhiều người dùng cùng lúc (dùng cho tạo nhóm / thêm thành viên E2EE)
  async getPublicKeysBatch(identifiers: string[]) {
    const clean = (identifiers || []).map((s) => s.trim()).filter(Boolean);
    if (clean.length === 0) return [];
    const lower = clean.map((s) => s.toLowerCase());
    return this.prisma.user.findMany({
      where: {
        OR: [
          { username: { in: lower } },
          { displayName: { in: clean } },
          { id: { in: clean } },
        ],
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        publicKey: true,
      },
    });
  }

  // Cập nhật Profile (Tên hiển thị, Avatar)
  async updateProfile(username: string, displayName?: string, avatarUrl?: string) {
    const cleanUsername = username.trim().toLowerCase();

    const user = await this.prisma.user.update({
      where: { username: cleanUsername },
      data: {
        displayName: displayName ? displayName.trim() : undefined,
        avatarUrl: avatarUrl !== undefined ? avatarUrl : undefined,
      },
    });

    const token = signJwt({
      sub: user.id,
      username: user.username,
      displayName: user.displayName,
    });

    return {
      success: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        publicKey: user.publicKey,
        encryptedPrivateKey: user.encryptedPrivateKey,
        keySalt: user.keySalt,
      },
    };
  }

  // Đổi mật khẩu (đồng thời cập nhật bản sao lưu Private Key đã mã hóa lại bằng mật khẩu mới nếu có)
  async changePassword(
    username: string,
    currentPassword: string,
    newPassword: string,
    encryptedPrivateKey?: string,
    keySalt?: string,
  ) {
    const cleanUsername = username.trim().toLowerCase();

    const user = await this.prisma.user.findUnique({
      where: { username: cleanUsername },
    });

    if (!user || !user.password) {
      throw new UnauthorizedException('Người dùng không tồn tại!');
    }

    // Kiểm tra mật khẩu cũ
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      throw new BadRequestException('Mật khẩu hiện tại không chính xác!');
    }

    // Kiểm tra độ phức tạp mật khẩu mới
    this.validatePasswordComplexity(newPassword);

    // Băm mật khẩu mới
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.prisma.user.update({
      where: { username: cleanUsername },
      data: {
        password: hashedPassword,
        ...(encryptedPrivateKey && keySalt ? { encryptedPrivateKey, keySalt } : {}),
      },
    });

    return {
      success: true,
      message: 'Đổi mật khẩu thành công!',
    };
  }

  // Lấy chi tiết thông tin hồ sơ của người dùng để xem thông tin
  async getUserInfo(identifier: string) {
    if (!identifier) return null;
    const cleanId = identifier.trim();
    return this.prisma.user.findFirst({
      where: {
        OR: [
          { username: cleanId.toLowerCase() },
          { id: cleanId },
          { displayName: cleanId },
        ],
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        phone: true,
        avatarUrl: true,
        publicKey: true,
        createdAt: true,
      },
    });
  }

  // Tìm kiếm bạn bè qua Số điện thoại hoặc Tên đăng nhập / Tên hiển thị (nếu để trống trả về danh sách gợi ý)
  async searchUsers(query?: string, currentUsername?: string) {
    const cleanQuery = query ? query.trim() : '';

    return this.prisma.user.findMany({
      where: {
        AND: [
          currentUsername ? { username: { not: currentUsername.toLowerCase() } } : {},
          cleanQuery
            ? {
                OR: [
                  { phone: { contains: cleanQuery } },
                  { username: { contains: cleanQuery.toLowerCase() } },
                  { displayName: { contains: cleanQuery } },
                ],
              }
            : {},
        ],
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        phone: true,
        avatarUrl: true,
        publicKey: true,
      },
      take: 25,
    });
  }

  /**
   * LẤY DANH SÁCH CÁC CUỘC TRÒ CHUYỆN GẦN ĐÂY CỦA USER TỪ SQL SERVER:
   * - Mục đích: Khi người dùng đăng nhập vào web, hệ thống tự động tải lại danh sách những người
   *   họ từng nhắn tin để hiển thị ở mục "CHAT RIÊNG 1-1" bên cột trái (kể cả khi đối phương đang Offline).
   * - Bao gồm: Tên bạn chat, Avatar, nội dung tin nhắn gần nhất, và thời gian gửi (giờ Việt Nam).
   */
  async getUserConversations(identifier: string) {
    if (!identifier) return [];
    const cleanId = identifier.trim();

    // Bước 1: Tìm thông tin người dùng hiện tại trong bảng users
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { username: cleanId.toLowerCase() },
          { displayName: cleanId },
        ],
      },
    });

    if (!user) return [];

    // Bước 2: Quét toàn bộ tin nhắn trong Database thuộc các phòng chat riêng ('dm_...')
    // mà người này có liên quan (hoặc là người gửi, hoặc tên nằm trong mã phòng)
    // Sắp xếp 'desc' (mới nhất lên đầu) để dễ lấy tin nhắn sau cùng.
    const messages = await this.prisma.message.findMany({
      where: {
        roomId: { startsWith: 'dm_' },
        OR: [
          { senderId: user.id },
          { roomId: { contains: user.username } },
          { roomId: { contains: user.displayName } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        sender: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatarUrl: true,
            phone: true,
            publicKey: true,
          },
        },
      },
    });

    const allUsers = await this.prisma.user.findMany({
      select: {
        id: true,
        username: true,
        displayName: true,
        phone: true,
        avatarUrl: true,
        publicKey: true,
      },
    });

    // Bước 3: Gom nhóm theo từng ĐỐI TÁC CHAT (Other User) thay vì thuần roomId
    // Điều này đảm bảo dù có bao nhiêu roomId biến thể thì giữa 2 người CHỈ CÓ 1 dòng trò chuyện duy nhất
    const conversationMap = new Map<string, any>();

    for (const msg of messages) {
      let otherUser: any = null;
      if (msg.senderId !== user.id) {
        otherUser = msg.sender;
      } else {
        const parts = msg.roomId.replace('dm_', '').split('_');
        for (const p of parts) {
          const match = allUsers.find(
            (u) =>
              u.id !== user.id &&
              (u.username.toLowerCase() === p.toLowerCase() ||
                u.displayName.toLowerCase() === p.toLowerCase()),
          );
          if (match) {
            otherUser = match;
            break;
          }
        }
      }

      if (!otherUser || otherUser.id === user.id) continue;

      const partnerKey = otherUser.id;
      if (!conversationMap.has(partnerKey)) {
        const canonicalRoomId = `dm_${[
          user.username.toLowerCase(),
          otherUser.username.toLowerCase(),
        ].sort().join('_')}`;

        let previewText = msg.content;
        if ((msg as any).isRevoked) {
          previewText = 'Tin nhắn đã được thu hồi';
        } else if (!previewText || !previewText.trim()) {
          if ((msg as any).fileUrl) {
            previewText = (msg as any).fileType?.startsWith('image/')
              ? '[Hình ảnh]'
              : `[Tệp] ${(msg as any).fileName || 'tài liệu'}`;
          }
        }

        conversationMap.set(partnerKey, {
          roomId: canonicalRoomId,
          contactName: otherUser.displayName || otherUser.username,
          lastMessage: previewText,
          lastTime: msg.createdAt.toISOString().replace('Z', '+07:00'),
          lastSender: msg.sender?.displayName || msg.sender?.username,
          contactUser: otherUser,
        });
      }
    }

    return Array.from(conversationMap.values());
  }
}
