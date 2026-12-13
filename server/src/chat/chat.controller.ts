import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Body,
  Query,
  Param,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import * as fs from 'fs';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('chat')
@UseGuards(JwtAuthGuard)
export class ChatController {
  constructor(
    private chatService: ChatService,
    private chatGateway: ChatGateway,
    private cloudinaryService: CloudinaryService,
  ) {}

  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (req, file, cb) => {
          const uploadPath = join(process.cwd(), 'uploads', 'chat');
          if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
          }
          cb(null, uploadPath);
        },
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          const ext = extname(file.originalname).toLowerCase();
          cb(null, `chat_${uniqueSuffix}${ext}`);
        },
      }),
      limits: {
        fileSize: 25 * 1024 * 1024, // Tối đa 25MB mỗi file
      },
    }),
  )
  async uploadFile(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Không tìm thấy tệp tải lên!');
    }

    // Xử lý encode tên file tiếng Việt chính xác
    let originalName = file.originalname;
    try {
      originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    } catch {
      originalName = file.originalname;
    }

    const uploadRes = await this.cloudinaryService.uploadFile(file, 'chat');

    return {
      success: true,
      fileUrl: uploadRes.fileUrl,
      fileName: originalName,
      fileType: file.mimetype || 'application/octet-stream',
      fileSize: file.size,
    };
  }

  // API lấy danh sách các nhóm chat của user đang đăng nhập
  @Get('groups')
  async getUserGroups(@Req() req: AuthenticatedRequest) {
    return this.chatService.getUserGroups(req.user!.username);
  }

  // API tạo nhóm chat mới (hỗ trợ lưu kèm khóa nhóm E2EE đã mã hóa cho từng thành viên)
  @Post('groups')
  async createGroup(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      name: string;
      creatorUsername?: string;
      memberUsernames: string[];
      memberKeys?: Record<string, Record<string, { w: string; spk: string }>>;
    },
  ) {
    const creatorUsername = req.user!.username;
    const group = await this.chatService.createGroup(
      body.name,
      creatorUsername,
      body.memberUsernames || [],
      body.memberKeys,
    );

    // Bắn socket thông báo nhóm mới cho tất cả thành viên
    this.chatGateway.notifyGroupCreated(group, [creatorUsername, ...(body.memberUsernames || [])]);

    return { success: true, group };
  }

  // API lấy khóa nhóm E2EE đã mã hóa riêng cho thành viên hiện tại
  @Get('groups/:id/my-key')
  async getMyGroupKey(@Req() req: AuthenticatedRequest, @Param('id') roomId: string) {
    try {
      return await this.chatService.getGroupKeysForUser(roomId, req.user!.sub);
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không có quyền truy cập khóa nhóm!');
    }
  }

  // API phân phối hoặc xoay vòng khóa nhóm E2EE (khi khởi tạo / thêm thành viên / kick thành viên)
  @Post('groups/:id/keys')
  async saveGroupKeys(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Body()
    body: {
      memberKeys: Record<string, Record<string, { w: string; spk: string }>>;
      rotateVersion?: boolean;
    },
  ) {
    try {
      const result = await this.chatService.saveGroupKeys(
        roomId,
        req.user!.sub,
        body.memberKeys || {},
        Boolean(body.rotateVersion),
      );
      this.chatGateway.notifyGroupKeysUpdated(roomId, result.keyVersion);
      return result;
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không thể cập nhật khóa nhóm!');
    }
  }

  // API lấy danh sách thành viên trong nhóm
  @Get('groups/:id/members')
  async getGroupMembers(@Req() req: AuthenticatedRequest, @Param('id') roomId: string) {
    const canAccess = await this.chatService.canUserAccessRoom(
      roomId,
      req.user!.sub,
      req.user!.username,
    );
    if (!canAccess) {
      throw new ForbiddenException('Bạn không phải thành viên của nhóm này!');
    }
    return this.chatService.getGroupMembers(roomId);
  }

  // API cập nhật tên và ảnh đại diện của nhóm
  @Put('groups/:id')
  async updateGroup(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Body() body: { name?: string; avatarUrl?: string; updatedBy?: string },
  ) {
    const canAccess = await this.chatService.canUserAccessRoom(
      roomId,
      req.user!.sub,
      req.user!.username,
    );
    if (!canAccess) {
      throw new ForbiddenException('Bạn không có quyền chỉnh sửa nhóm này!');
    }

    const result = await this.chatService.updateGroup(
      roomId,
      body.name,
      body.avatarUrl,
      req.user!.username,
    );

    // Bắn socket thông báo nhóm đã được cập nhật cho tất cả thành viên trong phòng
    this.chatGateway.server.to(roomId).emit('groupUpdated', result.group);

    if (result.systemMessages && result.systemMessages.length > 0) {
      for (const msg of result.systemMessages) {
        this.chatGateway.server.to(roomId).emit('newMessage', msg);
      }
    }

    return { success: true, ...result };
  }

  // API lấy danh sách toàn bộ file và ảnh đã gửi trong phòng chat
  @Get('rooms/:id/media')
  async getRoomMedia(@Req() req: AuthenticatedRequest, @Param('id') roomId: string) {
    const canAccess = await this.chatService.canUserAccessRoom(
      roomId,
      req.user!.sub,
      req.user!.username,
    );
    if (!canAccess) {
      throw new ForbiddenException('Bạn không có quyền xem tệp của phòng chat này!');
    }
    return this.chatService.getRoomMedia(roomId);
  }

  // API thêm thành viên mới vào nhóm
  @Post('groups/:id/members')
  async addGroupMembers(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Body()
    body: {
      memberUsernames: string[];
      addedBy?: string;
      memberKeys?: Record<string, Record<string, { w: string; spk: string }>>;
    },
  ) {
    const canAccess = await this.chatService.canUserAccessRoom(
      roomId,
      req.user!.sub,
      req.user!.username,
    );
    if (!canAccess) {
      throw new ForbiddenException('Bạn không phải thành viên của nhóm này!');
    }

    const result = await this.chatService.addGroupMembers(
      roomId,
      body.memberUsernames || [],
      req.user!.username,
      body.memberKeys,
    );

    const room = await this.chatService.getOrCreateRoom(roomId);
    const updatedGroup = {
      id: roomId,
      name: room.name,
      isGroup: true,
      keyVersion: (room as any).keyVersion || 1,
      memberCount: result.members.length,
      members: result.members,
    };

    const allTargetUsernames = [
      ...(body.memberUsernames || []),
      ...(result.addedUsernames || []),
      ...(result.addedDisplayNames || []),
    ];
    this.chatGateway.notifyGroupUpdated(roomId, allTargetUsernames, updatedGroup, result.systemMessage);

    return { success: true, result };
  }

  // API xóa nhóm chat (chỉ trưởng nhóm)
  @Delete('groups/:id')
  async deleteGroup(@Req() req: AuthenticatedRequest, @Param('id') roomId: string) {
    try {
      const result = await this.chatService.deleteGroup(roomId, req.user!.sub);
      this.chatGateway.notifyGroupDeleted(roomId);
      return { success: true, result };
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không có quyền xóa nhóm!');
    }
  }

  // API rời khỏi nhóm chat
  @Post('groups/:id/leave')
  async leaveGroup(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
  ) {
    const result = await this.chatService.leaveGroup(roomId, req.user!.username);
    if (result.groupDeleted) {
      this.chatGateway.notifyGroupDeleted(roomId);
    } else {
      const room = await this.chatService.getOrCreateRoom(roomId);
      const updatedGroup = {
        id: roomId,
        name: room.name,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.remainingCount,
        members: result.members,
      };
      this.chatGateway.server.to(roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.chatGateway.server.to(roomId).emit('newMessage', result.systemMessage);
      }
      if (result.transferSystemMessage) {
        this.chatGateway.server.to(roomId).emit('newMessage', result.transferSystemMessage);
      }
    }
    return { success: true, result };
  }

  // API chuyển quyền trưởng nhóm
  @Post('groups/:id/transfer-leader')
  async transferGroupLeader(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Body() body: { targetUserId: string; currentUsername?: string },
  ) {
    try {
      const result = await this.chatService.transferGroupLeader(
        roomId,
        body.targetUserId,
        req.user!.username,
      );
      const room = await this.chatService.getOrCreateRoom(roomId);
      const updatedGroup = {
        id: roomId,
        name: room.name,
        avatarUrl: (room as any).avatarUrl || null,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.members.length,
        members: result.members,
      };
      this.chatGateway.server.to(roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.chatGateway.server.to(roomId).emit('newMessage', result.systemMessage);
      }
      return { success: true, result };
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không có quyền chuyển trưởng nhóm!');
    }
  }

  // API xóa thành viên khỏi nhóm chat (Dành cho trưởng nhóm)
  @Delete('groups/:id/members/:userId')
  async removeGroupMember(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Param('userId') targetUserId: string,
  ) {
    try {
      const result = await this.chatService.removeGroupMember(
        roomId,
        targetUserId,
        req.user!.username,
      );
      const room = await this.chatService.getOrCreateRoom(roomId);
      const updatedGroup = {
        id: roomId,
        name: room.name,
        avatarUrl: (room as any).avatarUrl || null,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.remainingCount,
        members: result.members,
      };

      this.chatGateway.server.to(roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.chatGateway.server.to(roomId).emit('newMessage', result.systemMessage);
      }
      this.chatGateway.notifyMemberKicked(roomId, result.kickedUser, room.name);

      return { success: true, result };
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không có quyền xóa thành viên!');
    }
  }

  // API kick thành viên bằng POST để tránh các giới hạn method
  @Post('groups/:id/kick')
  async kickGroupMember(
    @Req() req: AuthenticatedRequest,
    @Param('id') roomId: string,
    @Body() body: { targetUserId: string; requesterUsername?: string },
  ) {
    try {
      const result = await this.chatService.removeGroupMember(
        roomId,
        body.targetUserId,
        req.user!.username,
      );
      const room = await this.chatService.getOrCreateRoom(roomId);
      const updatedGroup = {
        id: roomId,
        name: room.name,
        avatarUrl: (room as any).avatarUrl || null,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.remainingCount,
        members: result.members,
      };

      this.chatGateway.server.to(roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.chatGateway.server.to(roomId).emit('newMessage', result.systemMessage);
      }
      this.chatGateway.notifyMemberKicked(roomId, result.kickedUser, room.name);

      return { success: true, result };
    } catch (err: any) {
      throw new ForbiddenException(err.message || 'Không có quyền xóa thành viên!');
    }
  }

  // API xóa cuộc trò chuyện 1-1
  @Delete('conversations/:roomId')
  async deleteConversation(
    @Req() req: AuthenticatedRequest,
    @Param('roomId') roomId: string,
  ) {
    const canAccess = await this.chatService.canUserAccessRoom(
      roomId,
      req.user!.sub,
      req.user!.username,
    );
    if (!canAccess) {
      throw new ForbiddenException('Bạn không có quyền xóa cuộc trò chuyện này!');
    }
    const result = await this.chatService.deleteConversation(roomId);
    this.chatGateway.notifyConversationDeleted(roomId);
    return { success: true, result };
  }
}

