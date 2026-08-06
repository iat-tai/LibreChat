import { FileSources } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { MCPStoredFile, MCPFileTokenClaims } from '~/mcp/attachments';
import type { StrategyFunctions } from '~/types/files';
import type { ServerRequest } from '~/types/http';
import { isMCPFileInScope, verifyMCPFileToken } from '~/mcp/attachments';

type MCPDownloadRequest = ServerRequest;

type MCPDownloadFilter = {
  file_id: string;
  user: string;
  tenantId?: string;
};

type MCPDownloadStrategy = Partial<Pick<StrategyFunctions, 'getDownloadStream'>>;

export interface MCPFileDownloadDependencies {
  getFiles: (
    filter: MCPDownloadFilter,
    sort?: null,
    select?: Record<string, 0 | 1>,
  ) => Promise<MCPStoredFile[] | null>;
  getStrategyFunctions: (source: string) => MCPDownloadStrategy;
  getAppConfig: (options: { userId: string; tenantId?: string }) => Promise<AppConfig>;
  secret?: string;
}

function getDownloadToken(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function encodeFilename(filename: string): string {
  return encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function createMCPFileDownloadHandler({
  getFiles,
  getStrategyFunctions,
  getAppConfig,
  secret,
}: MCPFileDownloadDependencies): RequestHandler {
  return async (request, response) => {
    const req = request as MCPDownloadRequest;
    const token = getDownloadToken(req.query.token);
    if (!token) {
      response.status(401).json({ error: 'Invalid or expired file token' });
      return;
    }

    let claims: MCPFileTokenClaims;
    try {
      claims = verifyMCPFileToken(token, secret);
    } catch {
      response.status(401).json({ error: 'Invalid or expired file token' });
      return;
    }

    const routeFileId = req.params.file_id;
    if (!routeFileId || claims.fileId !== routeFileId) {
      response.status(401).json({ error: 'Invalid or expired file token' });
      return;
    }

    await tenantStorage.run(
      {
        userId: claims.userId,
        ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
      },
      async () => {
        try {
          req.user = {
            id: claims.userId,
            ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
          } as IUser;
          req.config = await getAppConfig({
            userId: claims.userId,
            ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
          });

          const files = await getFiles(
            {
              file_id: claims.fileId,
              user: claims.userId,
              ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
            },
            null,
            {
              file_id: 1,
              filename: 1,
              type: 1,
              source: 1,
              filepath: 1,
              storageKey: 1,
              bytes: 1,
              user: 1,
              tenantId: 1,
            },
          );
          const file = files?.[0];
          if (!file || !isMCPFileInScope(file, claims.userId, claims.tenantId)) {
            response.status(404).json({ error: 'File not found' });
            return;
          }
          if (!file.type?.toLowerCase().startsWith('image/')) {
            response.status(415).json({ error: 'Only image files are supported' });
            return;
          }

          const source = file.source ?? FileSources.local;
          let strategy: MCPDownloadStrategy;
          try {
            strategy = getStrategyFunctions(source);
          } catch {
            response.status(501).json({ error: 'File source cannot be downloaded' });
            return;
          }
          const { getDownloadStream } = strategy;
          const storagePath = file.storageKey || file.filepath;
          if (!getDownloadStream || !storagePath) {
            response.status(501).json({ error: 'File source cannot be downloaded' });
            return;
          }

          const stream = await getDownloadStream(req, storagePath);
          stream.on('error', (error) => {
            logger.error('[MCP file download] Stream failed', error);
            if (!response.headersSent) {
              response.status(500).end();
              return;
            }
            response.destroy(error instanceof Error ? error : undefined);
          });

          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Content-Type', file.type);
          response.setHeader('X-Content-Type-Options', 'nosniff');
          response.setHeader(
            'Content-Disposition',
            `inline; filename*=UTF-8''${encodeFilename(file.filename || file.file_id)}`,
          );
          if (typeof file.bytes === 'number' && Number.isFinite(file.bytes) && file.bytes >= 0) {
            response.setHeader('Content-Length', String(file.bytes));
          }
          stream.pipe(response);
        } catch (error) {
          logger.error('[MCP file download] Failed to serve signed image', error);
          if (!response.headersSent) {
            response.status(500).json({ error: 'Failed to download file' });
            return;
          }
          response.destroy(error instanceof Error ? error : undefined);
        }
      },
    );
  };
}
