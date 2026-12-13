import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { extractBearerToken, JwtPayload, verifyJwt } from './jwt.util';

export interface AuthenticatedRequest {
  headers: Record<string, string | undefined>;
  user?: JwtPayload;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearerToken(req.headers['authorization']);
    const payload = verifyJwt(token);

    if (!payload) {
      throw new UnauthorizedException('Phiên đăng nhập không hợp lệ hoặc đã hết hạn! Vui lòng đăng nhập lại.');
    }

    req.user = payload;
    return true;
  }
}
