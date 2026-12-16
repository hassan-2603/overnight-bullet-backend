import jwt from 'jsonwebtoken';
import { env } from '../../config/env';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'ADMIN' | 'TRADER';
}

export class AuthService {
  public issueToken(user: AuthUser): string {
    return jwt.sign(user, env.JWT_SECRET, { expiresIn: '24h' });
  }

  public verifyToken(token: string): AuthUser | null {
    try {
      return jwt.verify(token, env.JWT_SECRET) as AuthUser;
    } catch {
      return null;
    }
  }
}

export const authService = new AuthService();
