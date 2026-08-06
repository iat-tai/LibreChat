import { Readable } from 'node:stream';
import express from 'express';
import request from 'supertest';
import type { AppConfig } from '@librechat/data-schemas';
import { createMCPFileToken } from '~/mcp/attachments';
import { createMCPFileDownloadHandler } from './mcp';

const secret = 'route-test-secret-that-is-long-enough';

function createApp({
  getFiles = jest.fn().mockResolvedValue([
    {
      file_id: 'file-1',
      filename: 'photo.png',
      type: 'image/png',
      source: 'local',
      filepath: '/images/user-1/photo.png',
      bytes: 3,
      user: 'user-1',
      tenantId: 'tenant-1',
    },
  ]),
  getStrategyFunctions = jest.fn().mockReturnValue({
    getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('png'))),
  }),
} = {}) {
  const app = express();
  const getAppConfig = jest.fn().mockResolvedValue({} as AppConfig);
  app.get(
    '/api/files/mcp/:file_id',
    createMCPFileDownloadHandler({
      getFiles,
      getStrategyFunctions,
      getAppConfig,
      secret,
    }),
  );
  return { app, getFiles, getStrategyFunctions, getAppConfig };
}

function token(fileId = 'file-1', tenantId = 'tenant-1') {
  return createMCPFileToken({ fileId, userId: 'user-1', tenantId }, secret);
}

describe('signed MCP image downloads', () => {
  it('streams an owned image using only token-derived user and tenant scope', async () => {
    const { app, getFiles, getAppConfig } = createApp();
    const response = await request(app)
      .get('/api/files/mcp/file-1')
      .query({ token: token() })
      .expect(200);

    expect(response.body).toEqual(Buffer.from('png'));
    expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-file-metadata']).toBeUndefined();
    expect(getFiles).toHaveBeenCalledWith(
      { file_id: 'file-1', user: 'user-1', tenantId: 'tenant-1' },
      null,
      expect.any(Object),
    );
    expect(getAppConfig).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1' });
  });

  it('rejects missing, tampered, expired, and route-mismatched tokens before database access', async () => {
    const { app, getFiles } = createApp();

    await request(app).get('/api/files/mcp/file-1').expect(401);
    await request(app)
      .get('/api/files/mcp/file-1')
      .query({ token: `${token()}tampered` })
      .expect(401);
    await request(app)
      .get('/api/files/mcp/file-1')
      .query({
        token: createMCPFileToken({ fileId: 'file-1', userId: 'user-1' }, secret, -1),
      })
      .expect(401);
    await request(app).get('/api/files/mcp/file-2').query({ token: token() }).expect(401);

    expect(getFiles).not.toHaveBeenCalled();
  });

  it('does not serve missing, cross-scope, or non-image records', async () => {
    const missing = createApp({ getFiles: jest.fn().mockResolvedValue([]) });
    await request(missing.app).get('/api/files/mcp/file-1').query({ token: token() }).expect(404);

    const nonImage = createApp({
      getFiles: jest.fn().mockResolvedValue([
        {
          file_id: 'file-1',
          filename: 'notes.txt',
          type: 'text/plain',
          source: 'local',
          filepath: '/uploads/user-1/notes.txt',
          user: 'user-1',
          tenantId: 'tenant-1',
        },
      ]),
    });
    await request(nonImage.app).get('/api/files/mcp/file-1').query({ token: token() }).expect(415);
    expect(nonImage.getStrategyFunctions).not.toHaveBeenCalled();
  });

  it('rejects a record returned outside the signed user or tenant scope', async () => {
    const foreign = createApp({
      getFiles: jest.fn().mockResolvedValue([
        {
          file_id: 'file-1',
          filename: 'photo.png',
          type: 'image/png',
          source: 'local',
          filepath: '/images/user-2/photo.png',
          user: 'user-2',
          tenantId: 'tenant-2',
        },
      ]),
    });
    await request(foreign.app).get('/api/files/mcp/file-1').query({ token: token() }).expect(404);
    expect(foreign.getStrategyFunctions).not.toHaveBeenCalled();
  });

  it('returns 501 when the trusted storage record has no stream strategy', async () => {
    const { app } = createApp({
      getStrategyFunctions: jest.fn().mockReturnValue({}),
    });
    await request(app).get('/api/files/mcp/file-1').query({ token: token() }).expect(501);
  });

  it('returns 501 for an unsupported trusted storage source', async () => {
    const { app } = createApp({
      getStrategyFunctions: jest.fn(() => {
        throw new Error('unsupported source');
      }),
    });
    await request(app).get('/api/files/mcp/file-1').query({ token: token() }).expect(501);
  });
});
