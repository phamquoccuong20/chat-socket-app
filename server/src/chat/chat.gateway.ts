import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ChatService } from './chat.service';
import { extractBearerToken, JwtPayload, verifyJwt } from '../auth/jwt.util';

interface SendMessagePayload {
  roomId: string;
  sender?: string;
  content: string;
  recipient?: string;
  fileUrl?: string;
  fileName?: string;
  fileType?: string;
  fileSize?: number;
  replyToId?: string;
  replyToSender?: string;
  replyToContent?: string;
}

interface TypingPayload {
  roomId: string;
  username?: string;
  isTyping: boolean;
}

@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()) : '*',
    credentials: true,
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // Lưu danh sách người dùng online: socketId -> username (displayName hoặc username)
  private activeUsers = new Map<string, string>();

  constructor(private chatService: ChatService) {}

  private authenticateSocket(client: Socket, fallbackToken?: string): JwtPayload | null {
    const authToken =
      fallbackToken ||
      (client.handshake.auth?.token as string | undefined) ||
      extractBearerToken(client.handshake.headers?.authorization as string | undefined);

    const payload = verifyJwt(authToken);
    if (payload) {
      client.data.user = payload;
      return payload;
    }
    return (client.data.user as JwtPayload) || null;
  }

  private getAuthUser(client: Socket): JwtPayload | null {
    return (client.data.user as JwtPayload) || this.authenticateSocket(client);
  }

  handleConnection(client: Socket) {
    const authUser = this.authenticateSocket(client);
    console.log(
      `[Socket Connected]: ${client.id} (${authUser ? `auth:${authUser.username}` : 'guest'})`,
    );
    // Gửi danh sách online hiện tại cho client mới kết nối
    client.emit('onlineUsersList', Array.from(new Set(this.activeUsers.values())));
  }

  handleDisconnect(client: Socket) {
    const username = this.activeUsers.get(client.id);
    if (username) {
      this.activeUsers.delete(client.id);
      this.broadcastOnlineUsers();
      console.log(`[User Offline]: ${username} (${client.id})`);
    }
  }

  private broadcastOnlineUsers() {
    const users = Array.from(new Set(this.activeUsers.values()));
    this.server.emit('onlineUsersList', users);
  }

  @SubscribeMessage('logoutUser')
  handleLogoutUser(@ConnectedSocket() client: Socket) {
    const authUser = this.getAuthUser(client);
    const username = this.activeUsers.get(client.id);
    if (username) {
      this.activeUsers.delete(client.id);
      client.leave(`user:${username}`);
      if (authUser?.username) {
        client.leave(`user:${authUser.username}`);
        client.leave(`user:${authUser.username.toLowerCase()}`);
      }
      if (authUser?.sub) {
        client.leave(`user:${authUser.sub}`);
      }
      client.data.user = undefined;
      this.broadcastOnlineUsers();
      console.log(`[User Logged Out]: ${username} (${client.id})`);
    }
    return { status: 'logged_out' };
  }

  @SubscribeMessage('registerUser')
  async handleRegisterUser(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { username?: string; displayName?: string; token?: string },
  ) {
    const authUser = this.authenticateSocket(client, data?.token);
    if (!authUser) {
      return { status: 'unauthorized', error: 'Token xác thực không hợp lệ hoặc đã hết hạn!' };
    }

    // Luôn dùng thông tin người dùng thật từ JWT (không tin dữ liệu giả mạo từ client)
    const user = await this.chatService.getOrCreateUser(authUser.username);
    const activeDisplay = user?.displayName || authUser.displayName || authUser.username;

    this.activeUsers.set(client.id, activeDisplay);

    if (user) {
      if (user.username) {
        client.join(`user:${user.username}`);
        client.join(`user:${user.username.toLowerCase()}`);
      }
      if (user.displayName) {
        client.join(`user:${user.displayName}`);
        client.join(`user:${user.displayName.toLowerCase()}`);
      }
      if (user.id) {
        client.join(`user:${user.id}`);
      }
    }
    this.broadcastOnlineUsers();

    // Tự động gia nhập vào tất cả các nhóm mà user này là thành viên để nhận tin nhắn thời gian thực
    try {
      const userGroups = await this.chatService.getUserGroups(authUser.username);
      for (const g of userGroups) {
        client.join(g.id);
      }
    } catch (e) {
      console.error('Lỗi khi nạp danh sách nhóm của user vào socket:', e);
    }

    console.log(`[User Registered]: ${authUser.username}`);
    return { status: 'registered', username: authUser.username };
  }

  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; username?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { status: 'unauthorized', error: 'Vui lòng đăng nhập để truy cập phòng chat!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      data.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { status: 'forbidden', error: 'Bạn không có quyền truy cập phòng chat này!' };
    }

    client.join(data.roomId);

    let targetRoomId = data.roomId;
    if (data.roomId && data.roomId.startsWith('dm_')) {
      const canonical = await this.chatService.canonicalizeDmRoomId(data.roomId);
      targetRoomId = canonical.canonicalRoomId;
      client.join(canonical.canonicalRoomId);
      for (const v of canonical.variantRoomIds) {
        client.join(v);
      }
    }

    const user = await this.chatService.getOrCreateUser(authUser.username);
    this.activeUsers.set(client.id, user?.displayName || authUser.displayName || authUser.username);
    this.broadcastOnlineUsers();

    await this.chatService.getOrCreateRoom(targetRoomId);

    // Lấy lịch sử tin nhắn từ database và gửi về cho client vừa vào phòng
    const history = await this.chatService.getRoomMessages(targetRoomId);
    client.emit('roomHistory', { roomId: data.roomId, messages: history });
    if (targetRoomId !== data.roomId) {
      client.emit('roomHistory', { roomId: targetRoomId, messages: history });
    }

    return { status: 'joined', roomId: targetRoomId };
  }

  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SendMessagePayload,
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Phiên đăng nhập không hợp lệ!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { success: false, error: 'Bạn không có quyền gửi tin nhắn vào phòng này!' };
    }

    let targetRoomId = payload.roomId;
    let variants: string[] = [payload.roomId];
    let resolvedUser1: any = null;
    let resolvedUser2: any = null;

    if (payload.roomId && payload.roomId.startsWith('dm_')) {
      const canonical = await this.chatService.canonicalizeDmRoomId(payload.roomId);
      targetRoomId = canonical.canonicalRoomId;
      variants = canonical.variantRoomIds;
      resolvedUser1 = canonical.user1;
      resolvedUser2 = canonical.user2;
    }

    // Luôn gán người gửi theo tài khoản đã xác thực JWT (chống giả mạo người gửi)
    const savedMessage = await this.chatService.saveMessage(
      targetRoomId,
      authUser.username,
      payload.content,
      {
        fileUrl: payload.fileUrl,
        fileName: payload.fileName,
        fileType: payload.fileType,
        fileSize: payload.fileSize,
      },
      {
        replyToId: payload.replyToId,
        replyToSender: payload.replyToSender,
        replyToContent: payload.replyToContent,
      },
    );

    const isE2EE =
      Boolean(payload.content?.startsWith('E2EE:v1:')) ||
      Boolean(payload.content?.startsWith('E2EE:g1:'));
    console.log(
      `[Saved to DB] In ${targetRoomId} from ${authUser.username} [${isE2EE ? 'E2EE' : 'plain'}${payload.fileUrl ? '+file' : ''}]`,
    );

    // 2. Gửi tin nhắn đến canonical room VÀ tất cả phòng biến thể
    this.server.to(targetRoomId).emit('newMessage', savedMessage);
    for (const v of variants) {
      if (v !== targetRoomId) {
        this.server.to(v).emit('newMessage', { ...savedMessage, roomId: v });
      }
    }
    if (payload.roomId !== targetRoomId && !variants.includes(payload.roomId)) {
      this.server.to(payload.roomId).emit('newMessage', { ...savedMessage, roomId: payload.roomId });
    }

    // 3. Nếu là tin nhắn riêng 1-1, đồng thời báo cho recipient trong room cá nhân (gửi đúng 1 lần nhờ mảng rooms của Socket.IO)
    if (targetRoomId.startsWith('dm_')) {
      const recipientTargets = new Set<string>();
      const addTarget = (val?: string | null) => {
        if (!val) return;
        const clean = val.trim();
        if (!clean) return;
        recipientTargets.add(`user:${clean}`);
        recipientTargets.add(`user:${clean.toLowerCase()}`);
      };

      if (payload.recipient) {
        addTarget(payload.recipient);
      }
      if (resolvedUser1 && resolvedUser1.id !== authUser.sub) {
        addTarget(resolvedUser1.id);
        addTarget(resolvedUser1.username);
        addTarget(resolvedUser1.displayName);
      }
      if (resolvedUser2 && resolvedUser2.id !== authUser.sub) {
        addTarget(resolvedUser2.id);
        addTarget(resolvedUser2.username);
        addTarget(resolvedUser2.displayName);
      }

      const targetRoomList = Array.from(recipientTargets);
      if (targetRoomList.length > 0) {
        this.server.to(targetRoomList).emit('directMessageNotification', {
          sender: savedMessage.sender,
          senderUsername: authUser.username,
          content:
            payload.content ||
            (payload.fileType?.startsWith('image/')
              ? '[Hình ảnh]'
              : `[Tệp] ${payload.fileName || ''}`),
          roomId: targetRoomId,
          fileUrl: payload.fileUrl,
        });
      }
    }

    return savedMessage;
  }

  @SubscribeMessage('typing')
  async handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TypingPayload,
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) return;

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) return;

    client.to(payload.roomId).emit('userTyping', {
      username: authUser.displayName || authUser.username,
      isTyping: payload.isTyping,
    });
  }

  @SubscribeMessage('revokeMessage')
  async handleRevokeMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { messageId: string; roomId: string; username?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const revoked = await this.chatService.revokeMessage(payload.messageId, authUser.username);

      this.server.to(payload.roomId).emit('messageRevoked', {
        messageId: payload.messageId,
        roomId: payload.roomId,
      });

      console.log(`[Message Revoked] ID ${payload.messageId} by ${authUser.username} in ${payload.roomId}`);
      return { success: true, revoked };
    } catch (err: any) {
      console.error(`[Revoke Error]: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('togglePinMessage')
  async handleTogglePinMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { messageId: string; roomId: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { success: false, error: 'Bạn không có quyền thao tác trong phòng này!' };
    }

    try {
      const result = await this.chatService.togglePinMessage(payload.messageId, payload.roomId);
      this.server.to(payload.roomId).emit('messagePinned', result);

      console.log(`[Message Pin Toggled] ID ${payload.messageId} in ${payload.roomId}: ${result.isPinned}`);
      return { success: true, result };
    } catch (err: any) {
      console.error(`[Pin Error]: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('reactMessage')
  async handleReactMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { messageId: string; roomId: string; emoji: string; username?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { success: false, error: 'Bạn không có quyền thao tác trong phòng này!' };
    }

    try {
      const reactorName = authUser.displayName || authUser.username;
      const reactions = await this.chatService.reactToMessage(
        payload.messageId,
        payload.emoji,
        reactorName,
      );

      this.server.to(payload.roomId).emit('messageReactionUpdated', {
        messageId: payload.messageId,
        roomId: payload.roomId,
        reactions,
      });

      return { success: true, reactions };
    } catch (err: any) {
      console.error(`[Reaction Error]: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  // Thông báo khi khóa nhóm E2EE được cập nhật / xoay vòng
  notifyGroupKeysUpdated(roomId: string, keyVersion: number) {
    this.server.to(roomId).emit('groupKeysUpdated', { roomId, keyVersion });
  }

  // Thông báo tới các thành viên khi nhóm mới được tạo
  notifyGroupCreated(group: any, memberUsernames: string[]) {
    for (const u of memberUsernames) {
      if (!u) continue;
      this.server.to(`user:${u}`).emit('groupCreated', group);
      this.server.to(`user:${u.toLowerCase()}`).emit('groupCreated', group);
      try {
        this.server.in(`user:${u}`).socketsJoin(group.id);
        this.server.in(`user:${u.toLowerCase()}`).socketsJoin(group.id);
      } catch {}
    }
  }

  // Thông báo tới nhóm khi có thành viên mới được thêm vào
  notifyGroupUpdated(roomId: string, newMemberUsernames: string[], updatedGroup: any, systemMessage?: any) {
    for (const u of newMemberUsernames) {
      if (!u) continue;
      this.server.to(`user:${u}`).emit('groupCreated', updatedGroup);
      this.server.to(`user:${u.toLowerCase()}`).emit('groupCreated', updatedGroup);
      try {
        this.server.in(`user:${u}`).socketsJoin(roomId);
        this.server.in(`user:${u.toLowerCase()}`).socketsJoin(roomId);
      } catch {}
    }
    this.server.to(roomId).emit('groupUpdated', updatedGroup);

    if (systemMessage) {
      this.server.to(roomId).emit('newMessage', systemMessage);
    }
  }

  @SubscribeMessage('createGroup')
  async handleCreateGroup(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      name: string;
      creatorUsername?: string;
      memberUsernames: string[];
      memberKeys?: Record<string, Record<string, { w: string; spk: string }>>;
    },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const group = await this.chatService.createGroup(
        payload.name,
        authUser.username,
        payload.memberUsernames,
        payload.memberKeys,
      );
      client.join(group.id);
      this.notifyGroupCreated(group, [authUser.username, ...payload.memberUsernames]);
      return { success: true, group };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('addGroupMembers')
  async handleAddGroupMembers(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      roomId: string;
      memberUsernames: string[];
      addedBy?: string;
      memberKeys?: Record<string, Record<string, { w: string; spk: string }>>;
    },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { success: false, error: 'Bạn không phải thành viên của nhóm này!' };
    }

    try {
      const result = await this.chatService.addGroupMembers(
        payload.roomId,
        payload.memberUsernames,
        authUser.username,
        payload.memberKeys,
      );
      const room = await this.chatService.getOrCreateRoom(payload.roomId);
      const updatedGroup = {
        id: payload.roomId,
        name: room.name,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.members.length,
        members: result.members,
      };
      const allTargetUsernames = [
        ...payload.memberUsernames,
        ...(result.addedUsernames || []),
        ...(result.addedDisplayNames || []),
      ];
      this.notifyGroupUpdated(payload.roomId, allTargetUsernames, updatedGroup, result.systemMessage);
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  // Thông báo tới các thành viên khi nhóm bị xóa
  notifyGroupDeleted(roomId: string) {
    this.server.to(roomId).emit('groupDeleted', { roomId });
  }

  // Thông báo tới thành viên khi bị đuổi khỏi nhóm
  notifyMemberKicked(roomId: string, kickedUser: any, groupName: string) {
    const uName = kickedUser?.username;
    const payload = {
      roomId,
      groupName,
      kickedUserId: kickedUser?.id,
      kickedUsername: uName,
      kickedDisplayName: kickedUser?.displayName,
    };

    if (uName) {
      this.server.to(`user:${uName}`).emit('kickedFromGroup', payload);
      this.server.to(`user:${uName.toLowerCase()}`).emit('kickedFromGroup', payload);
      try {
        this.server.in(`user:${uName}`).socketsLeave(roomId);
        this.server.in(`user:${uName.toLowerCase()}`).socketsLeave(roomId);
      } catch {}
    }
    this.server.to(roomId).emit('memberKicked', payload);
  }

  @SubscribeMessage('kickGroupMember')
  async handleKickGroupMember(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomId: string; targetUserId: string; requesterUsername?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const result = await this.chatService.removeGroupMember(
        payload.roomId,
        payload.targetUserId,
        authUser.username,
      );
      const room = await this.chatService.getOrCreateRoom(payload.roomId);
      const updatedGroup = {
        id: payload.roomId,
        name: room.name,
        avatarUrl: (room as any).avatarUrl || null,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.remainingCount,
        members: result.members,
      };

      this.server.to(payload.roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.server.to(payload.roomId).emit('newMessage', result.systemMessage);
      }
      this.notifyMemberKicked(payload.roomId, result.kickedUser, room.name);
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  // Thông báo khi cuộc trò chuyện 1-1 bị xóa
  notifyConversationDeleted(roomId: string) {
    this.server.to(roomId).emit('conversationDeleted', { roomId });
  }

  @SubscribeMessage('deleteGroup')
  async handleDeleteGroup(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomId: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const result = await this.chatService.deleteGroup(payload.roomId, authUser.sub);
      this.notifyGroupDeleted(payload.roomId);
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('leaveGroup')
  async handleLeaveGroup(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomId: string; username?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const result = await this.chatService.leaveGroup(payload.roomId, authUser.username);
      client.leave(payload.roomId);

      if (result.groupDeleted) {
        this.notifyGroupDeleted(payload.roomId);
      } else {
        const room = await this.chatService.getOrCreateRoom(payload.roomId);
        const updatedGroup = {
          id: payload.roomId,
          name: room.name,
          isGroup: true,
          keyVersion: (room as any).keyVersion || 1,
          memberCount: result.remainingCount,
          members: result.members,
        };
        this.server.to(payload.roomId).emit('groupUpdated', updatedGroup);
        if (result.systemMessage) {
          this.server.to(payload.roomId).emit('newMessage', result.systemMessage);
        }
        if (result.transferSystemMessage) {
          this.server.to(payload.roomId).emit('newMessage', result.transferSystemMessage);
        }
      }

      client.emit('leftGroupSuccess', { roomId: payload.roomId });
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('transferGroupLeader')
  async handleTransferLeader(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomId: string; targetUserId: string; currentUsername?: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    try {
      const result = await this.chatService.transferGroupLeader(
        payload.roomId,
        payload.targetUserId,
        authUser.username,
      );
      const room = await this.chatService.getOrCreateRoom(payload.roomId);
      const updatedGroup = {
        id: payload.roomId,
        name: room.name,
        avatarUrl: (room as any).avatarUrl || null,
        isGroup: true,
        keyVersion: (room as any).keyVersion || 1,
        memberCount: result.members.length,
        members: result.members,
      };
      this.server.to(payload.roomId).emit('groupUpdated', updatedGroup);
      if (result.systemMessage) {
        this.server.to(payload.roomId).emit('newMessage', result.systemMessage);
      }
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  @SubscribeMessage('deleteConversation')
  async handleDeleteConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomId: string },
  ) {
    const authUser = this.getAuthUser(client);
    if (!authUser) {
      return { success: false, error: 'Chưa xác thực người dùng!' };
    }

    const canAccess = await this.chatService.canUserAccessRoom(
      payload.roomId,
      authUser.sub,
      authUser.username,
    );
    if (!canAccess) {
      return { success: false, error: 'Bạn không có quyền xóa cuộc trò chuyện này!' };
    }

    try {
      const result = await this.chatService.deleteConversation(payload.roomId);
      this.notifyConversationDeleted(payload.roomId);
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }
}
