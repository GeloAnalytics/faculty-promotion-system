import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { SessionUser } from '../types';
import { UserRole } from '@prisma/client';
import { parseCookieHeader } from '../utils/cookie.utils';
import { prisma } from '../config/db';

interface SessionTokenPayload {
  sub: string;
  email: string;
  fullName: string;
  employeeId: string | null;
  role: SessionUser['role'];
  mustChangePassword: boolean;
}

// The signed token is valid for 7 days, so on its own it would keep working
// after an admin deactivates or deletes the account, or changes its role.
// Re-check the account against the database, briefly cached so a page full of
// parallel API calls costs one lookup rather than one each.
const ACCOUNT_CACHE_TTL_MS = 30_000;
const ACCOUNT_CACHE_MAX_ENTRIES = 500;
type AccountState = { accountActive: boolean; role: UserRole; mustChangePassword: boolean; fullName: string; employeeId: string | null } | null;
const accountCache = new Map<string, { state: AccountState; expiresAt: number }>();

export function invalidateAccountCache(userId?: string) {
  if (userId) {
    accountCache.delete(userId);
  } else {
    accountCache.clear();
  }
}

async function loadAccountState(userId: string): Promise<AccountState> {
  const cached = accountCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.state;
  }

  const state = await prisma.user.findUnique({
    where: { id: userId },
    select: { accountActive: true, role: true, mustChangePassword: true, fullName: true, employeeId: true },
  });

  if (accountCache.size >= ACCOUNT_CACHE_MAX_ENTRIES) {
    accountCache.clear();
  }
  accountCache.set(userId, { state, expiresAt: Date.now() + ACCOUNT_CACHE_TTL_MS });
  return state;
}

export const attachSessionUser = async (req: Request, res: Response, next: NextFunction) => {
  let token = req.headers.authorization?.split(' ')[1];

  if (!token && req.headers.cookie) {
    const cookies = parseCookieHeader(req.headers.cookie);
    token = cookies['fps_session'];
  }

  if (!token) return next();

  let decoded: SessionTokenPayload;
  try {
    decoded = jwt.verify(token, env.AUTH_SECRET) as SessionTokenPayload;
  } catch (error) {
    // Ignore invalid token, user remains unauthenticated
    return next();
  }

  let account: AccountState | undefined;
  try {
    account = await loadAccountState(decoded.sub);
  } catch {
    // Database unreachable: every data endpoint is failing too, so fall back
    // to the signed claims rather than turning an outage into a logout.
    account = undefined;
  }

  if (account === null || (account && !account.accountActive)) {
    // Deleted or deactivated since the token was issued.
    return next();
  }

  req.user = {
    id: decoded.sub,
    email: decoded.email,
    fullName: account?.fullName ?? decoded.fullName,
    employeeId: account ? account.employeeId : decoded.employeeId ?? null,
    role: account?.role ?? decoded.role,
    mustChangePassword: account?.mustChangePassword ?? decoded.mustChangePassword ?? false,
  };
  return next();
};

export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return next();
};

export const requireRole = (...allowedRoles: UserRole[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!allowedRoles.includes(req.user.role as UserRole)) {
      return res.status(403).json({ error: 'You do not have access to this workspace' });
    }

    return next();
  };
};
