import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { Errors } from '../utils/errors';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthPayload {
  sub: string;
  role: UserRole;
  email?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
      rawBody?: Buffer;
    }
  }
}

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  try {
    const authHeader = req.headers.authorization;
    let token: string | undefined;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (typeof req.query.token === 'string' && req.query.token.length > 0) {
      // Allows EventSource (SSE) clients in browsers to authenticate via query string
      token = req.query.token;
    }

    if (!token) {
      throw Errors.unauthorized('Missing Bearer token');
    }

    const decoded = jwt.verify(token, env.jwtSecret) as AuthPayload;
    if (!decoded.sub || !decoded.role) {
      throw Errors.unauthorized('Invalid token payload');
    }

    req.user = decoded;
    next();
  } catch (err) {
    if (err instanceof Error && err.name === 'JsonWebTokenError') {
      next(Errors.unauthorized('Invalid token'));
      return;
    }
    if (err instanceof Error && err.name === 'TokenExpiredError') {
      next(Errors.unauthorized('Token expired'));
      return;
    }
    next(err);
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(Errors.unauthorized());
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(Errors.forbidden(`Role '${req.user.role}' is not permitted for this endpoint`));
      return;
    }
    next();
  };
}
