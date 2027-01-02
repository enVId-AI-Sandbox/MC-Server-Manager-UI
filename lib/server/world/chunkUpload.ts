import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const WORLD_CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB — safely below Cloudflare 100 MB cap
export const WORLD_UPLOAD_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const UPLOAD_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export interface WorldChunkMeta {
    uploadId: string;
    userEmail: string;
    serverId: string;
    fileName: string;
    totalSize: number;
    receivedBytes: number;
    createdAt: number;
    updatedAt: number;
}

export function getWorldChunkRoot(): string {
    return path.join(os.tmpdir(), 'mms-world-chunks');
}

export function isValidUploadId(value: unknown): value is string {
    return typeof value === 'string' && UPLOAD_ID_PATTERN.test(value);
}

export function generateUploadId(): string {
    return crypto.randomUUID();
}

export function getWorldChunkPaths(uploadId: string): { partPath: string; metaPath: string } | null {
    if (!isValidUploadId(uploadId)) return null;
    const root = path.resolve(getWorldChunkRoot());
    const safeId = uploadId.toLowerCase();
    const partPath = path.resolve(root, `${safeId}.zip.part`);
    const metaPath = path.resolve(root, `${safeId}.meta.json`);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (!partPath.startsWith(prefix) || !metaPath.startsWith(prefix)) return null;
    return { partPath, metaPath };
}

export async function cleanupStaleWorldUploads(maxAgeMs = WORLD_UPLOAD_TTL_MS): Promise<void> {
    const root = getWorldChunkRoot();
    let entries: string[];
    try {
        entries = await fs.readdir(root);
    } catch {
        return;
    }
    const now = Date.now();
    for (const name of entries) {
        const target = path.join(root, name);
        try {
            const stat = await fs.stat(target);
            if (now - stat.mtimeMs > maxAgeMs) {
                await fs.rm(target, { force: true });
            }
        } catch {
            // Ignore race if already removed
        }
    }
}

export async function initWorldChunkUpload(input: {
    userEmail: string;
    serverId: string;
    fileName: string;
    totalSize: number;
    maxBytes: number;
}): Promise<WorldChunkMeta> {
    if (!Number.isFinite(input.totalSize) || input.totalSize <= 0) {
        throw new Error('The world archive appears to be empty.');
    }
    if (input.totalSize > input.maxBytes) {
        throw new Error(`The world is larger than ${Math.round(input.maxBytes / (1024 * 1024))} MB.`);
    }
    await fs.mkdir(getWorldChunkRoot(), { recursive: true });
    await cleanupStaleWorldUploads();

    const uploadId = generateUploadId();
    const paths = getWorldChunkPaths(uploadId);
    if (!paths) throw new Error('Could not initialize world upload.');

    const now = Date.now();
    const meta: WorldChunkMeta = {
        uploadId,
        userEmail: input.userEmail,
        serverId: input.serverId,
        fileName: path.basename(input.fileName),
        totalSize: Math.floor(input.totalSize),
        receivedBytes: 0,
        createdAt: now,
        updatedAt: now,
    };

    await fs.writeFile(paths.partPath, Buffer.alloc(0));
    await fs.writeFile(paths.metaPath, JSON.stringify(meta), 'utf8');
    return meta;
}

export async function readWorldChunkMeta(uploadId: string): Promise<WorldChunkMeta | null> {
    const paths = getWorldChunkPaths(uploadId);
    if (!paths) return null;
    try {
        const raw = await fs.readFile(/*turbopackIgnore: true*/ paths.metaPath, 'utf8');
        return JSON.parse(raw) as WorldChunkMeta;
    } catch {
        return null;
    }
}

export async function appendWorldChunk(input: {
    uploadId: string;
    userEmail: string;
    serverId: string;
    offset: number;
    chunk: Buffer;
    maxBytes: number;
}): Promise<{ ok: true; meta: WorldChunkMeta } | { ok: false; status: number; message: string; receivedBytes?: number }> {
    const paths = getWorldChunkPaths(input.uploadId);
    if (!paths) return { ok: false, status: 400, message: 'Invalid upload ID.' };
    const meta = await readWorldChunkMeta(input.uploadId);
    if (!meta) return { ok: false, status: 404, message: 'Upload session not found or expired.' };
    if (meta.userEmail !== input.userEmail || meta.serverId !== input.serverId) {
        return { ok: false, status: 403, message: 'Upload session does not belong to this server.' };
    }
    if (!Number.isInteger(input.offset) || input.offset !== meta.receivedBytes) {
        return {
            ok: false,
            status: 409,
            message: 'Chunk offset mismatch.',
            receivedBytes: meta.receivedBytes,
        };
    }
    if (input.chunk.length === 0) {
        return { ok: false, status: 400, message: 'Chunk payload is empty.' };
    }
    const nextSize = meta.receivedBytes + input.chunk.length;
    if (nextSize > meta.totalSize || nextSize > input.maxBytes) {
        return { ok: false, status: 413, message: 'Uploaded data exceeds declared world size.' };
    }

    const handle = await fs.open(/*turbopackIgnore: true*/ paths.partPath, 'r+');
    try {
        let written = 0;
        while (written < input.chunk.length) {
            const res = await handle.write(input.chunk, written, input.chunk.length - written, input.offset + written);
            written += res.bytesWritten;
        }
    } finally {
        await handle.close();
    }

    const updated: WorldChunkMeta = {
        ...meta,
        receivedBytes: nextSize,
        updatedAt: Date.now(),
    };
    await fs.writeFile(/*turbopackIgnore: true*/ paths.metaPath, JSON.stringify(updated), 'utf8');
    return { ok: true, meta: updated };
}

export async function removeWorldChunkUpload(uploadId: string): Promise<void> {
    const paths = getWorldChunkPaths(uploadId);
    if (!paths) return;
    await fs.rm(/*turbopackIgnore: true*/ paths.partPath, { force: true }).catch(() => undefined);
    await fs.rm(/*turbopackIgnore: true*/ paths.metaPath, { force: true }).catch(() => undefined);
}
