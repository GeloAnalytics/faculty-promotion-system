import { Request, Response } from 'express';
import { AuditLogAction } from '@prisma/client';
import { prisma } from '../config/db';

const AUDIT_PAGE_SIZE_DEFAULT = 50;
const AUDIT_PAGE_SIZE_MAX = 200;

// Newest-first, cursor-paged (cursor = id of the last row already shown).
export const getAuditLog = async (req: Request, res: Response) => {
  const requestedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), AUDIT_PAGE_SIZE_MAX)
    : AUDIT_PAGE_SIZE_DEFAULT;

  const action = typeof req.query.action === 'string' ? req.query.action : undefined;
  if (action && !Object.values(AuditLogAction).includes(action as AuditLogAction)) {
    return res.status(400).json({ error: 'Unknown audit action' });
  }
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : undefined;

  const rows = await prisma.auditLog.findMany({
    where: action ? { action: action as AuditLogAction } : undefined,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    include: { user: { select: { fullName: true, email: true, role: true } } },
  });

  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map((row) => ({
    id: row.id,
    action: row.action,
    createdAt: row.createdAt,
    actor: row.user ? { fullName: row.user.fullName, email: row.user.email, role: row.user.role } : null,
    targetId: row.targetId,
    details: row.details,
  }));

  return res.json({ items, nextCursor: hasMore ? items[items.length - 1].id : null });
};

export const getDatabaseOverview = async (_req: Request, res: Response) => {
  const [userCount, profileCount, documentCount, trainingCount, predictionCount] = await Promise.all([
    prisma.user.count(),
    prisma.facultyProfile.count(),
    prisma.uploadedDocument.count(),
    prisma.trainingExample.count(),
    prisma.prediction.count(),
  ]);

  const [recentUsers, recentProfiles, recentDocuments, recentTrainingExamples] = await Promise.all([
    prisma.user.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        createdAt: true,
      },
    }),
    prisma.facultyProfile.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        employeeId: true,
        name: true,
        semester: true,
        createdAt: true,
      },
    }),
    prisma.uploadedDocument.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        originalName: true,
        mimeType: true,
        kind: true,
        createdAt: true,
        profileId: true,
      },
    }),
    prisma.trainingExample.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        labelPromoted: true,
        datasetSplit: true,
        createdAt: true,
        profileId: true,
      },
    }),
  ]);

  return res.json({
    counts: {
      users: userCount,
      facultyProfiles: profileCount,
      uploadedDocuments: documentCount,
      trainingExamples: trainingCount,
      predictions: predictionCount,
    },
    recent: {
      users: recentUsers,
      facultyProfiles: recentProfiles,
      uploadedDocuments: recentDocuments,
      trainingExamples: recentTrainingExamples,
    },
  });
};
