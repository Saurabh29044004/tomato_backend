import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, withTransaction } from '../../config/db';
import { signToken, UserRole } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';

export const authRouter = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

authRouter.post('/register', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = registerSchema.parse(req.body);
    const passwordHash = await bcrypt.hash(data.password, 10);

    const user = await withTransaction(async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE email = $1', [data.email]);
      if (existing.rowCount && existing.rowCount > 0) {
        throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }

      const inserted = await client.query<{ id: string; email: string; name: string; role: UserRole }>(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role`,
        [data.email, passwordHash, data.name, data.role]
      );
      const created = inserted.rows[0];

      if (data.role === 'restaurant') {
        await client.query(
          `INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
          [created.id, data.name, data.lat ?? 12.9716, data.lng ?? 77.5946]
        );
      } else if (data.role === 'rider') {
        await client.query(
          `INSERT INTO riders (id, capacity) VALUES ($1, $2)`,
          [created.id, data.capacity ?? 2]
        );
      }

      return created;
    });

    const token = signToken({ sub: user.id, role: user.role, email: user.email });
    res.status(201).json({ user, token });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = loginSchema.parse(req.body);
    const result = await query<{
      id: string;
      email: string;
      name: string;
      role: UserRole;
      password_hash: string;
    }>('SELECT id, email, name, role, password_hash FROM users WHERE email = $1', [data.email]);

    const user = result.rows[0];
    if (!user) {
      throw Errors.unauthorized('Invalid email or password');
    }

    const ok = await bcrypt.compare(data.password, user.password_hash);
    if (!ok) {
      throw Errors.unauthorized('Invalid email or password');
    }

    const token = signToken({ sub: user.id, role: user.role, email: user.email });
    res.json({
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
      token,
    });
  } catch (err) {
    next(err);
  }
});
