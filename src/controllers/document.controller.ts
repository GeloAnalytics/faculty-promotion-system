import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { UserRole, AuditLogAction } from '@prisma/client';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  canViewUploadedDocument,
  parseDocumentKind,
  parseEmployeeUploadType,
  parseUploadPanelKey,
  findUploadPanelDefinition,
  processUploadedDocument,
  describeUploadProcessingError,
  resolveStoredDocumentPath,
  removePersistedDocumentFile,
} from '../utils/document.utils';
import { getDownloadStream } from '../services/storage.service';
import { getSupabase } from '../config/supabase';
import { ocrConfig } from '../config/globals';
import { continueDocumentOcr } from '../utils/ocrContinuation';
import { ocrBudgetForRequest } from '../ocr';
import { ProcessedUploadResult } from '../types';

function readJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

function readOptionalString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : null;
}

// The stored mimeType is whatever the uploading browser claimed. Echoing it back
// would let an uploader serve text/html or image/svg+xml from this origin (stored
// XSS against whoever opens the preview link, e.g. an admin), so only the formats
// the app accepts are ever served inline; anything else downloads as opaque bytes.
const PREVIEWABLE_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};
const PREVIEWABLE_MIME_TYPES = new Set(Object.values(PREVIEWABLE_TYPES));

export function safePreviewContentType(mimeType: string | null | undefined, originalName: string): string {
  const declared = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (PREVIEWABLE_MIME_TYPES.has(declared)) {
    return declared;
  }
  const extension = /\.[a-z0-9]+$/i.exec(originalName)?.[0].toLowerCase() ?? '';
  return PREVIEWABLE_TYPES[extension] ?? 'application/octet-stream';
}

// Header values cannot hold CR/LF or characters above U+00FF (Node throws, so a
// name like "Certificate – 2024.pdf" made the preview return a 500), so send an
// ASCII fallback plus the RFC 5987 UTF-8 form.
export function buildInlineDisposition(originalName: string): string {
  const fallback = originalName.replace(/[^ -~]/g, '_').replace(/["\\]/g, '_') || 'document';
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(originalName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export const extractDocuments = async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  const uploadedFiles = Array.isArray(req.files) ? req.files : [];
  if (!uploadedFiles.length) {
    return res.status(400).json({ error: 'No documents uploaded' });
  }

  const kind = parseDocumentKind(req.body.kind);
  const uploadType = parseEmployeeUploadType(req.body.uploadType);
  const panelKey = parseUploadPanelKey(req.body.panelKey);
  const panelDefinition = findUploadPanelDefinition(panelKey);
  const requestedProfileId =
    typeof req.body.profileId === 'string' && req.body.profileId.trim() ? req.body.profileId : null;
  const results: ProcessedUploadResult[] = [];
  const failures: Array<{ originalName: string; error: string }> = [];

  if (uploadType === 'score-sheet' && uploadedFiles.length > 1) {
    return res.status(400).json({
      error: 'Score sheet uploads accept one file only',
    });
  }

  for (const file of uploadedFiles) {
    try {
      const result = await processUploadedDocument({
        file,
        ownerUserId: req.user!.id,
        requestedProfileId,
        kind,
        panelKey,
        panelTitle: panelDefinition.title,
        uploadType,
        ocrConfig: ocrBudgetForRequest(requestStartedAt, ocrConfig),
        ownerIdentity: { fullName: req.user!.fullName, employeeId: req.user!.employeeId },
      });

      await prisma.auditLog.create({
        data: {
          action: AuditLogAction.UPLOAD,
          userId: req.user!.id,
          targetId: result.documentId,
          details: { originalName: file.originalname, panelKey, uploadType },
        },
      });

      results.push(result);
    } catch (error) {
      failures.push({
        originalName: file.originalname,
        error: describeUploadProcessingError(error),
      });
    }
  }

  if (!results.length) {
    return res.status(400).json({
      error: failures[0]?.error ?? 'No documents could be processed',
      failures,
    });
  }

  return res.json({
    fileType: results[0].fileType,
    documentId: results[0].documentId,
    panelKey,
    uploadType,
    profileId: results[0].profileId,
    linkage: results[0].linkage,
    textPreview: results[0].textPreview,
    analysis: results[0].analysis,
    results,
    failures,
    summary: {
      requestedCount: uploadedFiles.length,
      successCount: results.length,
      failureCount: failures.length,
    },
  });
};

export const viewDocument = async (req: Request, res: Response) => {
  const document = await prisma.uploadedDocument.findUnique({
    where: { id: req.params.documentId },
    select: {
      id: true,
      ownerUserId: true,
      originalName: true,
      mimeType: true,
      extractionMetadata: true,
      profile: {
        select: {
          createdByUserId: true,
        },
      },
    },
  });

  if (!document) {
    return res.status(404).json({ error: 'Uploaded document not found' });
  }

  if (
    !canViewUploadedDocument({
      requesterRole: req.user!.role,
      requesterUserId: req.user!.id,
      ownerUserId: document.ownerUserId,
      profileCreatedByUserId: document.profile?.createdByUserId ?? null,
    })
  ) {
    return res.status(403).json({ error: 'You can only view documents tied to your account' });
  }

  const stored = resolveStoredDocumentPath(document.extractionMetadata);
  if (!stored) {
    return res.status(404).json({ error: 'Stored document file is unavailable for preview' });
  }

  res.setHeader('Content-Type', safePreviewContentType(document.mimeType, document.originalName));
  res.setHeader('Content-Disposition', buildInlineDisposition(document.originalName));
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");

  try {
    const stream = await getDownloadStream(stored);
    await pipeline(stream, res);
  } catch {
    return res.status(404).json({ error: 'Stored document file is unavailable for preview' });
  }
};

export const replaceDocument = async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  const file = req.file;
  if (!file) {
    return res.status(400).json({ error: 'No replacement document uploaded' });
  }

  const document = await prisma.uploadedDocument.findUnique({
    where: { id: req.params.documentId },
    select: {
      id: true,
      ownerUserId: true,
      profileId: true,
      kind: true,
      originalName: true,
      extractionMetadata: true,
      profile: {
        select: {
          createdByUserId: true,
        },
      },
    },
  });

  if (!document) {
    return res.status(404).json({ error: 'Uploaded document not found' });
  }

  if (req.user!.role === UserRole.EMPLOYEE && document.ownerUserId !== req.user!.id) {
    return res.status(403).json({ error: 'You can only replace your own uploaded documents' });
  }

  const metadata = readJsonObject(document.extractionMetadata);
  const kind = parseDocumentKind(readOptionalString(req.body.kind) ?? document.kind);
  const uploadType = parseEmployeeUploadType(readOptionalString(req.body.uploadType) ?? metadata.uploadType);
  const panelKey = parseUploadPanelKey(readOptionalString(req.body.panelKey) ?? metadata.panelKey);
  const panelDefinition = findUploadPanelDefinition(panelKey);
  const ownerUserId = document.ownerUserId ?? document.profile?.createdByUserId ?? req.user!.id;

  const result = await processUploadedDocument({
    file,
    ownerUserId,
    requestedProfileId: document.profileId,
    kind,
    panelKey,
    panelTitle: panelDefinition.title,
    uploadType,
    ocrConfig: ocrBudgetForRequest(requestStartedAt, ocrConfig),
  });

  const storedPath = resolveStoredDocumentPath(document.extractionMetadata);
  await prisma.uploadedDocument.delete({
    where: { id: document.id },
  });

  await prisma.auditLog.create({
    data: {
      action: AuditLogAction.REPLACE,
      userId: req.user!.id,
      targetId: result.documentId,
      details: {
        oldDocumentId: document.id,
        oldOriginalName: document.originalName,
        newOriginalName: result.originalName,
      },
    },
  });

  const storage = readJsonObject(metadata.storage);
  await removePersistedDocumentFile(storage);

  return res.json({
    replaced: true,
    oldDocumentId: document.id,
    oldOriginalName: document.originalName,
    documentId: result.documentId,
    originalName: result.originalName,
    fileType: result.fileType,
    panelKey: result.panelKey,
    uploadType: result.uploadType,
    profileId: result.profileId,
    linkage: result.linkage,
    textPreview: result.textPreview,
    analysis: result.analysis,
    message: `${document.originalName} was replaced with ${result.originalName}`,
  });
};

export const deleteDocument = async (req: Request, res: Response) => {
  const document = await prisma.uploadedDocument.findUnique({
    where: { id: req.params.documentId },
    select: {
      id: true,
      ownerUserId: true,
      originalName: true,
      extractionMetadata: true,
    },
  });

  if (!document) {
    return res.status(404).json({ error: 'Uploaded document not found' });
  }

  if (req.user!.role === UserRole.EMPLOYEE && document.ownerUserId !== req.user!.id) {
    return res.status(403).json({ error: 'You can only delete your own uploaded documents' });
  }

  const storedPath = resolveStoredDocumentPath(document.extractionMetadata);
  await prisma.uploadedDocument.delete({
    where: { id: document.id },
  });

  await prisma.auditLog.create({
    data: {
      action: AuditLogAction.DELETE,
      userId: req.user!.id,
      targetId: document.id,
      details: {
        originalName: document.originalName,
      },
    },
  });

  const metadata = readJsonObject(document.extractionMetadata);
  const storage = readJsonObject(metadata.storage);
  await removePersistedDocumentFile(storage);

  return res.json({
    deleted: true,
    documentId: document.id,
    originalName: document.originalName,
    message: `${document.originalName} was deleted successfully`,
  });
};

/**
 * POST /api/documents/:documentId/continue-ocr
 * Reads the next batch of pages of a long scan whose first OCR pass ran out
 * of time, appends the text and re-scores the document. The client calls it
 * until `nextPage` is null.
 */
export const continueOcr = async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  const document = await prisma.uploadedDocument.findUnique({
    where: { id: req.params.documentId },
    select: { id: true, ownerUserId: true, originalName: true, mimeType: true, extractedText: true, extractionMetadata: true },
  });

  if (!document) {
    return res.status(404).json({ error: 'Uploaded document not found' });
  }
  if (req.user!.role !== UserRole.ADMIN && document.ownerUserId !== req.user!.id) {
    return res.status(403).json({ error: 'You can only process documents you uploaded' });
  }

  const result = await continueDocumentOcr(document, ocrBudgetForRequest(requestStartedAt, ocrConfig));
  if (result.status === 'failed') {
    return res.status(502).json({ ...result, error: result.error ?? 'OCR could not continue' });
  }
  return res.json(result);
};
