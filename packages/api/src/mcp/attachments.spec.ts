import type { JsonSchemaType } from '@librechat/agents';
import {
  appendMCPAttachmentDescription,
  createMCPFileDownloadURL,
  createMCPFileToken,
  getMCPAttachmentSpec,
  getMCPFileBaseURL,
  injectMCPAttachments,
  removeMCPAttachmentParam,
  verifyMCPFileToken,
} from './attachments';

const imageSchema = {
  type: 'object',
  properties: {
    prompt: { type: 'string' },
    images: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          download_url: { type: 'string' },
          file_id: { type: 'string' },
        },
      },
      minItems: 1,
      maxItems: 2,
    },
  },
  required: ['prompt', 'images'],
} as JsonSchemaType;

describe('MCP attachment bridge', () => {
  it('leaves ordinary MCP tool arguments unchanged without attachment metadata', async () => {
    const toolArguments = { query: 'LibreChat', images: ['model-owned-value'] };
    const getFiles = jest.fn();

    await expect(
      injectMCPAttachments({
        toolArguments,
        spec: undefined,
        userId: 'user-1',
        getFiles,
        createDownloadUrl: () => 'https://chat.example/file',
      }),
    ).resolves.toBe(toolArguments);
    expect(getFiles).not.toHaveBeenCalled();
  });

  it('extracts one attachment parameter shared by both metadata protocols', () => {
    expect(
      getMCPAttachmentSpec({
        inputSchema: imageSchema,
        _meta: {
          'openai/fileParams': ['images'],
          'tai/attachmentParams': ['images'],
          'tai/attachmentAccept': ['image/png', 'image/*'],
          ignored: { secret: true },
        },
      }),
    ).toEqual({
      param: 'images',
      accept: ['image/png', 'image/*'],
      required: true,
      minItems: 1,
      maxItems: 2,
    });
  });

  it('rejects ambiguous or non-array attachment parameters', () => {
    expect(
      getMCPAttachmentSpec({
        inputSchema: imageSchema,
        _meta: {
          'openai/fileParams': ['images'],
          'tai/attachmentParams': ['mask'],
        },
      }),
    ).toBeUndefined();
    expect(
      getMCPAttachmentSpec({
        inputSchema: imageSchema,
        _meta: { 'openai/fileParams': ['prompt'] },
      }),
    ).toBeUndefined();
  });

  it('removes Host-managed parameters from the model schema without mutating the source', () => {
    const spec = getMCPAttachmentSpec({
      inputSchema: imageSchema,
      _meta: { 'openai/fileParams': ['images'] },
    });
    const modelSchema = removeMCPAttachmentParam(imageSchema, spec);

    expect(modelSchema?.properties).not.toHaveProperty('images');
    expect(modelSchema?.required).toEqual(['prompt']);
    expect(imageSchema.properties).toHaveProperty('images');
    expect(appendMCPAttachmentDescription('Edit an image.', spec)).toMatch(
      /supplied automatically by LibreChat/,
    );
  });

  it('loads owned files in request order and overwrites model-supplied file arguments', async () => {
    const spec = getMCPAttachmentSpec({
      inputSchema: imageSchema,
      _meta: { 'tai/attachmentParams': ['images'], 'tai/attachmentAccept': ['image/*'] },
    });
    let receivedFilter: { file_id: { $in: string[] }; user: string; tenantId?: string } | undefined;
    const result = await injectMCPAttachments({
      toolArguments: {
        prompt: 'remove background',
        images: [{ download_url: 'https://attacker.invalid/file' }],
      },
      spec,
      requestFiles: [{ file_id: 'second' }, { file_id: 'first' }, { file_id: 'document' }],
      userId: 'user-1',
      tenantId: 'tenant-1',
      getFiles: async (filter) => {
        receivedFilter = filter;
        return [
          {
            file_id: 'first',
            filename: 'first.png',
            type: 'image/png',
            user: 'user-1',
            tenantId: 'tenant-1',
          },
          {
            file_id: 'document',
            filename: 'notes.txt',
            type: 'text/plain',
            user: 'user-1',
            tenantId: 'tenant-1',
          },
          {
            file_id: 'second',
            filename: 'second.jpg',
            type: 'image/jpeg',
            user: 'user-1',
            tenantId: 'tenant-1',
          },
        ];
      },
      createDownloadUrl: (file) => `https://chat.example/files/${file.file_id}`,
    });

    expect(receivedFilter).toEqual({
      file_id: { $in: ['second', 'first', 'document'] },
      user: 'user-1',
      tenantId: 'tenant-1',
    });
    expect(result).toEqual({
      prompt: 'remove background',
      images: [
        {
          download_url: 'https://chat.example/files/second',
          file_id: 'second',
          mime_type: 'image/jpeg',
          file_name: 'second.jpg',
        },
        {
          download_url: 'https://chat.example/files/first',
          file_id: 'first',
          mime_type: 'image/png',
          file_name: 'first.png',
        },
      ],
    });
  });

  it('never injects non-image records even when server metadata accepts them', async () => {
    const spec = getMCPAttachmentSpec({
      inputSchema: imageSchema,
      _meta: { 'tai/attachmentParams': ['images'], 'tai/attachmentAccept': ['*/*'] },
    });

    await expect(
      injectMCPAttachments({
        toolArguments: { prompt: 'edit' },
        spec,
        requestFiles: [{ file_id: 'document' }],
        userId: 'user-1',
        getFiles: async () => [{ file_id: 'document', type: 'text/plain', user: 'user-1' }],
        createDownloadUrl: () => 'https://chat.example/file',
      }),
    ).rejects.toThrow(/enough supported image attachments/);
  });

  it('rejects records returned outside the requested user or tenant scope', async () => {
    const spec = getMCPAttachmentSpec({
      inputSchema: imageSchema,
      _meta: { 'openai/fileParams': ['images'] },
    });

    await expect(
      injectMCPAttachments({
        toolArguments: { prompt: 'edit' },
        spec,
        requestFiles: [{ file_id: 'foreign' }],
        userId: 'user-1',
        tenantId: 'tenant-1',
        getFiles: async () => [
          {
            file_id: 'foreign',
            type: 'image/png',
            user: 'user-2',
            tenantId: 'tenant-2',
          },
        ],
        createDownloadUrl: () => 'https://chat.example/file',
      }),
    ).rejects.toThrow(/enough supported image attachments/);
  });

  it('fails clearly when required current-message images are missing or exceed maxItems', async () => {
    const spec = getMCPAttachmentSpec({
      inputSchema: imageSchema,
      _meta: { 'openai/fileParams': ['images'] },
    });
    const base = {
      toolArguments: { prompt: 'edit' },
      spec,
      userId: 'user-1',
      getFiles: async () => [],
      createDownloadUrl: () => 'https://chat.example/file',
    };

    await expect(injectMCPAttachments(base)).rejects.toThrow(/Attach an image/);
    await expect(
      injectMCPAttachments({
        ...base,
        requestFiles: [{ file_id: 'a' }, { file_id: 'b' }, { file_id: 'c' }],
        getFiles: async () => [
          { file_id: 'a', type: 'image/png', user: 'user-1' },
          { file_id: 'b', type: 'image/png', user: 'user-1' },
          { file_id: 'c', type: 'image/png', user: 'user-1' },
        ],
      }),
    ).rejects.toThrow(/at most 2/);
  });
});

describe('MCP file tokens', () => {
  const secret = 'test-secret-that-is-long-enough';

  it('round-trips scoped claims and rejects expired tokens', () => {
    const token = createMCPFileToken(
      { fileId: 'file-1', userId: 'user-1', tenantId: 'tenant-1' },
      secret,
    );
    expect(verifyMCPFileToken(token, secret)).toEqual({
      fileId: 'file-1',
      userId: 'user-1',
      tenantId: 'tenant-1',
    });

    const expired = createMCPFileToken({ fileId: 'file-1', userId: 'user-1' }, secret, -1);
    expect(() => verifyMCPFileToken(expired, secret)).toThrow();
  });

  it('builds a signed URL while preserving a configured deployment subpath', () => {
    const url = new URL(
      createMCPFileDownloadURL({
        fileId: 'file/1',
        userId: 'user-1',
        baseUrl: 'https://chat.example/librechat',
        secret,
      }),
    );

    expect(url.pathname).toBe('/librechat/api/files/mcp/file%2F1');
    expect(verifyMCPFileToken(url.searchParams.get('token') ?? '', secret).fileId).toBe('file/1');
  });

  it('prefers MCP_FILE_BASE_URL and validates its protocol', () => {
    expect(
      getMCPFileBaseURL({
        MCP_FILE_BASE_URL: 'https://mcp-download.example/base/',
        DOMAIN_CLIENT: 'https://browser.example',
      }),
    ).toBe('https://mcp-download.example/base');
    expect(() => getMCPFileBaseURL({ MCP_FILE_BASE_URL: 'ftp://files.example' })).toThrow(
      /HTTP or HTTPS/,
    );
  });
});
