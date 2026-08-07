import jwt from 'jsonwebtoken';
import type { JsonSchemaType } from '@librechat/agents';

const OPENAI_FILE_PARAMS = 'openai/fileParams';
const TAI_ATTACHMENT_PARAMS = 'tai/attachmentParams';
const TAI_ATTACHMENT_ACCEPT = 'tai/attachmentAccept';
const MCP_FILE_TOKEN_AUDIENCE = 'librechat-mcp-file';
const MCP_FILE_TOKEN_ISSUER = 'librechat';
const MCP_FILE_TOKEN_TTL_SECONDS = 5 * 60;

type JsonSchemaObject = JsonSchemaType & {
  properties?: Record<string, JsonSchemaType>;
  required?: string[];
  minItems?: number;
  maxItems?: number;
};

export interface MCPAttachmentSpec {
  param: string;
  accept: string[];
  required: boolean;
  minItems?: number;
  maxItems?: number;
}

export interface MCPToolAttachmentMetadata {
  _meta?: Record<string, unknown>;
  inputSchema?: JsonSchemaType;
}

export interface MCPFileDescriptor {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

export interface MCPStoredFile {
  file_id: string;
  filename?: string;
  type?: string;
  source?: string;
  filepath?: string;
  storageKey?: string;
  bytes?: number;
  user?: string | { toString: () => string };
  tenantId?: string | { toString: () => string };
}

export interface MCPFileTokenClaims {
  fileId: string;
  userId: string;
  tenantId?: string;
}

type MCPFileFilter = {
  file_id: { $in: string[] };
  user: string;
  tenantId?: string;
};

type GetMCPFiles = (
  filter: MCPFileFilter,
  sort?: null,
  select?: Record<string, 0 | 1>,
) => Promise<MCPStoredFile[] | null>;

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }

  const values: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      return undefined;
    }
    const normalized = item.trim();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      values.push(normalized);
    }
  }
  return values;
}

function getArraySchema(
  schema: JsonSchemaType | undefined,
  param: string,
): JsonSchemaObject | null {
  if (!schema || typeof schema !== 'object') {
    return null;
  }
  const root = schema as JsonSchemaObject;
  const property = root.properties?.[param];
  if (!property || typeof property !== 'object') {
    return null;
  }
  const arraySchema = property as JsonSchemaObject;
  return arraySchema.type === 'array' ? arraySchema : null;
}

/**
 * Extracts the supported file-parameter declarations without retaining arbitrary MCP metadata.
 * Both metadata protocols may be present, but v1 intentionally supports one distinct array field.
 */
export function getMCPAttachmentSpec(
  tool: MCPToolAttachmentMetadata,
): MCPAttachmentSpec | undefined {
  const metadata = tool._meta;
  if (!metadata) {
    return undefined;
  }

  const openAIParams = getStringArray(metadata[OPENAI_FILE_PARAMS]);
  const taiParams = getStringArray(metadata[TAI_ATTACHMENT_PARAMS]);
  if (!openAIParams && !taiParams) {
    return undefined;
  }

  const params = [...new Set([...(openAIParams ?? []), ...(taiParams ?? [])])];
  if (params.length !== 1) {
    return undefined;
  }

  const param = params[0];
  const arraySchema = getArraySchema(tool.inputSchema, param);
  if (!arraySchema) {
    return undefined;
  }

  const accept = getStringArray(metadata[TAI_ATTACHMENT_ACCEPT]) ?? ['image/*'];
  const root = tool.inputSchema as JsonSchemaObject;
  return {
    param,
    accept,
    required: root.required?.includes(param) === true,
    ...(Number.isInteger(arraySchema.minItems) && arraySchema.minItems! >= 0
      ? { minItems: arraySchema.minItems }
      : {}),
    ...(Number.isInteger(arraySchema.maxItems) && arraySchema.maxItems! >= 0
      ? { maxItems: arraySchema.maxItems }
      : {}),
  };
}

/** Removes Host-managed attachment fields from the schema exposed to the model. */
export function removeMCPAttachmentParam(
  schema: JsonSchemaType | undefined,
  spec: MCPAttachmentSpec | undefined,
): JsonSchemaType | undefined {
  if (!schema || !spec || typeof schema !== 'object') {
    return schema;
  }

  const root = schema as JsonSchemaObject;
  const properties = { ...(root.properties ?? {}) };
  delete properties[spec.param];
  const required = root.required?.filter((name) => name !== spec.param);

  return {
    ...root,
    properties,
    ...(required ? { required } : {}),
  } as JsonSchemaType;
}

export function appendMCPAttachmentDescription(
  description: string | undefined,
  spec: MCPAttachmentSpec | undefined,
): string | undefined {
  if (!spec) {
    return description;
  }
  const note =
    'Image attachments from the current user message are supplied automatically by LibreChat.';
  return description ? `${description}\n\n${note}` : note;
}

function matchesMimeType(mimeType: string, accepted: string[]): boolean {
  const normalized = mimeType.toLowerCase();
  return accepted.some((pattern) => {
    const value = pattern.toLowerCase();
    if (value === '*/*') {
      return true;
    }
    if (value.endsWith('/*')) {
      return normalized.startsWith(value.slice(0, -1));
    }
    return normalized === value;
  });
}

function getScopeId(value: MCPStoredFile['user'] | MCPStoredFile['tenantId']): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return value?.toString();
}

export function isMCPFileInScope(file: MCPStoredFile, userId: string, tenantId?: string): boolean {
  if (getScopeId(file.user) !== userId) {
    return false;
  }
  return getScopeId(file.tenantId) === tenantId;
}

function getRequestFileIds(files: Array<{ file_id?: string }> | undefined): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const file of files ?? []) {
    const fileId = file?.file_id;
    if (typeof fileId !== 'string' || fileId === '' || seen.has(fileId)) {
      continue;
    }
    seen.add(fileId);
    ids.push(fileId);
  }
  return ids;
}

export async function injectMCPAttachments({
  toolArguments,
  spec,
  requestFiles,
  userId,
  tenantId,
  getFiles,
  createDownloadUrl,
}: {
  toolArguments: Record<string, unknown> | string;
  spec: MCPAttachmentSpec | undefined;
  requestFiles?: Array<{ file_id?: string }>;
  userId?: string;
  tenantId?: string;
  getFiles: GetMCPFiles;
  createDownloadUrl: (file: MCPStoredFile) => Promise<string> | string;
}): Promise<Record<string, unknown> | string> {
  if (!spec) {
    return toolArguments;
  }
  if (!userId) {
    throw new Error('Unable to resolve the user for MCP image attachments');
  }
  if (!toolArguments || typeof toolArguments !== 'object' || Array.isArray(toolArguments)) {
    throw new Error('MCP tools with image attachments require object arguments');
  }

  const nextArguments = { ...toolArguments };
  delete nextArguments[spec.param];
  const fileIds = getRequestFileIds(requestFiles);
  if (fileIds.length === 0) {
    if (spec.required || (spec.minItems ?? 0) > 0) {
      throw new Error('Attach an image to the current message before calling this MCP tool');
    }
    return nextArguments;
  }

  const filter: MCPFileFilter = {
    file_id: { $in: fileIds },
    user: userId,
    ...(tenantId ? { tenantId } : {}),
  };
  const files =
    (await getFiles(filter, null, {
      file_id: 1,
      filename: 1,
      type: 1,
      source: 1,
      filepath: 1,
      storageKey: 1,
      bytes: 1,
      user: 1,
      tenantId: 1,
    })) ?? [];
  const byId = new Map(files.map((file) => [file.file_id, file]));
  const acceptedFiles: MCPStoredFile[] = [];
  for (const fileId of fileIds) {
    const file = byId.get(fileId);
    if (
      !file?.type ||
      !isMCPFileInScope(file, userId, tenantId) ||
      !file.type.toLowerCase().startsWith('image/') ||
      !matchesMimeType(file.type, spec.accept)
    ) {
      continue;
    }
    acceptedFiles.push(file);
  }

  const minimum = Math.max(spec.required ? 1 : 0, spec.minItems ?? 0);
  if (acceptedFiles.length < minimum) {
    throw new Error('The current message does not contain enough supported image attachments');
  }
  if (spec.maxItems != null && acceptedFiles.length > spec.maxItems) {
    throw new Error(
      `This MCP tool accepts at most ${spec.maxItems} image attachment${spec.maxItems === 1 ? '' : 's'}`,
    );
  }
  if (acceptedFiles.length === 0) {
    return nextArguments;
  }

  const descriptors: MCPFileDescriptor[] = [];
  for (const file of acceptedFiles) {
    descriptors.push({
      download_url: await createDownloadUrl(file),
      file_id: file.file_id,
      ...(file.type ? { mime_type: file.type } : {}),
      ...(file.filename ? { file_name: file.filename } : {}),
    });
  }
  nextArguments[spec.param] = descriptors;
  return nextArguments;
}

function getTokenSecret(secret?: string): string {
  const value = secret ?? process.env.JWT_SECRET;
  if (!value) {
    throw new Error('JWT_SECRET is required for MCP file download URLs');
  }
  return value;
}

export function createMCPFileToken(
  claims: MCPFileTokenClaims,
  secret?: string,
  expiresInSeconds: number = MCP_FILE_TOKEN_TTL_SECONDS,
): string {
  return jwt.sign(
    {
      file_id: claims.fileId,
      tenant_id: claims.tenantId,
      purpose: MCP_FILE_TOKEN_AUDIENCE,
    },
    getTokenSecret(secret),
    {
      algorithm: 'HS256',
      audience: MCP_FILE_TOKEN_AUDIENCE,
      issuer: MCP_FILE_TOKEN_ISSUER,
      subject: claims.userId,
      expiresIn: expiresInSeconds,
    },
  );
}

export function verifyMCPFileToken(token: string, secret?: string): MCPFileTokenClaims {
  const payload = jwt.verify(token, getTokenSecret(secret), {
    algorithms: ['HS256'],
    audience: MCP_FILE_TOKEN_AUDIENCE,
    issuer: MCP_FILE_TOKEN_ISSUER,
  });
  if (
    typeof payload === 'string' ||
    payload.purpose !== MCP_FILE_TOKEN_AUDIENCE ||
    typeof payload.file_id !== 'string' ||
    typeof payload.sub !== 'string' ||
    (payload.tenant_id != null && typeof payload.tenant_id !== 'string')
  ) {
    throw new Error('Invalid MCP file token claims');
  }
  return {
    fileId: payload.file_id,
    userId: payload.sub,
    ...(payload.tenant_id ? { tenantId: payload.tenant_id } : {}),
  };
}

export function getMCPFileBaseURL(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.MCP_FILE_BASE_URL || env.DOMAIN_CLIENT || env.DOMAIN_SERVER;
  if (!value) {
    throw new Error('MCP_FILE_BASE_URL, DOMAIN_CLIENT, or DOMAIN_SERVER must be configured');
  }
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('MCP file base URL must use HTTP or HTTPS');
  }
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

export function createMCPFileDownloadURL({
  fileId,
  userId,
  tenantId,
  baseUrl = getMCPFileBaseURL(),
  secret,
}: MCPFileTokenClaims & { baseUrl?: string; secret?: string }): string {
  const normalizedBase = `${baseUrl.replace(/\/$/, '')}/`;
  const url = new URL(`api/files/mcp/${encodeURIComponent(fileId)}`, normalizedBase);
  url.searchParams.set('token', createMCPFileToken({ fileId, userId, tenantId }, secret));
  return url.toString();
}
