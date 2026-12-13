import {
  Controller,
  Post,
  Get,
  Put,
  Body,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import * as fs from 'fs';
import { AuthService } from './auth.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { AuthenticatedRequest, JwtAuthGuard } from './jwt-auth.guard';

@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private cloudinaryService: CloudinaryService,
  ) {}

  // API upload file avatar vào thư mục uploads/avatars/
  @Post('upload-avatar')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('avatar', {
      storage: diskStorage({
        destination: (req, file, cb) => {
          const uploadPath = join(process.cwd(), 'uploads', 'avatars');
          if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
          }
          cb(null, uploadPath);
        },
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          const ext = extname(file.originalname).toLowerCase();
          cb(null, `avatar_${uniqueSuffix}${ext}`);
        },
      }),
      fileFilter: (req, file, cb) => {
        if (!file.mimetype.match(/\/(jpg|jpeg|png|gif|webp)$/)) {
          return cb(
            new BadRequestException('Chỉ chấp nhận các định dạng ảnh (jpg, jpeg, png, gif, webp)!'),
            false,
          );
        }
        cb(null, true);
      },
      limits: {
        fileSize: 5 * 1024 * 1024, // 5MB tối đa
      },
    }),
  )
  async uploadAvatar(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Không tìm thấy file ảnh tải lên!');
    }
    const uploadRes = await this.cloudinaryService.uploadFile(file, 'avatars');
    return {
      success: true,
      avatarUrl: uploadRes.fileUrl,
      filename: file.filename,
    };
  }

  @Post('register')
  async register(
    @Body()
    body: {
      username: string;
      displayName: string;
      password: string;
      phone?: string;
      publicKey?: string;
      encryptedPrivateKey?: string;
      keySalt?: string;
    },
  ) {
    return this.authService.register(body.username, body.displayName, body.password, body.phone, {
      publicKey: body.publicKey,
      encryptedPrivateKey: body.encryptedPrivateKey,
      keySalt: body.keySalt,
    });
  }

  @Post('login')
  async login(@Body() body: { account: string; password: string }) {
    return this.authService.login(body.account, body.password);
  }

  // API lưu/đồng bộ cặp khóa E2EE (Public Key + Encrypted Private Key Backup) cho tài khoản đang đăng nhập
  @Put('e2ee-keys')
  @UseGuards(JwtAuthGuard)
  async saveE2eeKeys(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      publicKey: string;
      encryptedPrivateKey: string;
      keySalt: string;
    },
  ) {
    return this.authService.saveE2eeKeys(
      req.user!.username,
      body.publicKey,
      body.encryptedPrivateKey,
      body.keySalt,
    );
  }

  // API lấy Public Key của 1 người dùng để thiết lập mã hóa đầu cuối
  @Get('public-key')
  @UseGuards(JwtAuthGuard)
  async getPublicKey(@Query('user') identifier: string) {
    return this.authService.getPublicKey(identifier);
  }

  // API lấy Public Key của nhiều người dùng (dùng cho nhóm chat E2EE)
  @Post('public-keys')
  @UseGuards(JwtAuthGuard)
  async getPublicKeysBatch(@Body() body: { users: string[] }) {
    return this.authService.getPublicKeysBatch(body.users || []);
  }

  // API tìm kiếm người dùng theo Số điện thoại hoặc Tên
  @Get('search')
  @UseGuards(JwtAuthGuard)
  async searchUsers(
    @Req() req: AuthenticatedRequest,
    @Query('q') query: string,
    @Query('current') currentUsername?: string,
  ) {
    return this.authService.searchUsers(query, req.user?.username || currentUsername);
  }

  // API xem thông tin chi tiết của một người dùng
  @Get('user-info')
  @UseGuards(JwtAuthGuard)
  async getUserInfo(@Query('user') identifier: string) {
    return this.authService.getUserInfo(identifier);
  }

  // API lấy danh sách các cuộc trò chuyện gần đây của người dùng từ Database
  // Chỉ trả về cuộc trò chuyện của chính user đã xác thực bằng JWT
  @Get('conversations')
  @UseGuards(JwtAuthGuard)
  async getConversations(@Req() req: AuthenticatedRequest) {
    return this.authService.getUserConversations(req.user!.username);
  }

  @Put('profile')
  @UseGuards(JwtAuthGuard)
  async updateProfile(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      username?: string;
      displayName?: string;
      avatarUrl?: string;
    },
  ) {
    return this.authService.updateProfile(req.user!.username, body.displayName, body.avatarUrl);
  }

  @Put('change-password')
  @UseGuards(JwtAuthGuard)
  async changePassword(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      username?: string;
      currentPassword: string;
      newPassword: string;
      encryptedPrivateKey?: string;
      keySalt?: string;
    },
  ) {
    return this.authService.changePassword(
      req.user!.username,
      body.currentPassword,
      body.newPassword,
      body.encryptedPrivateKey,
      body.keySalt,
    );
  }
}
