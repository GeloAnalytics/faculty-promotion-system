import { Router } from 'express';
import { getAuditLog, getDatabaseOverview } from '../controllers/admin.controller';
import { requireAuth, requireRole } from '../middlewares/auth.middleware';
import { UserRole } from '@prisma/client';
import { catchAsync } from '../utils/catchAsync';

const router = Router();

router.get('/database-overview', requireAuth, requireRole(UserRole.ADMIN), catchAsync(getDatabaseOverview));

router.get('/audit-log', requireAuth, requireRole(UserRole.ADMIN), catchAsync(getAuditLog));

export default router;
