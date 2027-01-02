import { NextRequest, NextResponse } from 'next/server';
import { authorizeFile, isDenied } from '@/lib/server/fileAccess';
import { MAX_WORLD_MB } from '@/lib/server/world/install';
import {
    appendWorldChunk,
    initWorldChunkUpload,
    readWorldChunkMeta,
    removeWorldChunkUpload,
    WORLD_CHUNK_SIZE_BYTES,
} from '@/lib/server/world/chunkUpload';

/**
 * POST /api/server/world/chunk
 *
 * Chunked world zip uploader so large worlds bypass reverse-proxy request caps (e.g. Cloudflare 100 MB)
 * and Next.js middleware limits:
 *   - ?action=init     JSON { server, fileName, totalSize } -> { uploadId, chunkSize }
 *   - ?action=append   Raw binary body; query params: server, uploadId, offset
 *   - ?action=abort    JSON { server, uploadId } -> cleans up temporary chunk file
 */
export async function POST(request: NextRequest) {
    try {
        const url = new URL(request.url);
        const action = url.searchParams.get('action') ?? '';
        const maxBytes = MAX_WORLD_MB * 1024 * 1024;

        if (action === 'init') {
            const body = await request.json().catch(() => ({})) as {
                server?: string;
                fileName?: string;
                totalSize?: number;
            };
            const serverId = String(body.server ?? '');
            const fileName = String(body.fileName ?? '');
            const totalSize = Number(body.totalSize ?? 0);

            if (!/\.zip$/i.test(fileName)) {
                return NextResponse.json({ message: 'Zip the world folder and upload the .zip file.' }, { status: 400 });
            }

            const access = await authorizeFile(request, serverId, 'upload', '/world');
            if (isDenied(access)) return access.response;

            const meta = await initWorldChunkUpload({
                userEmail: access.user.email,
                serverId: access.server.uniqueId,
                fileName,
                totalSize,
                maxBytes,
            });
            return NextResponse.json({
                success: true,
                uploadId: meta.uploadId,
                chunkSize: WORLD_CHUNK_SIZE_BYTES,
                totalSize: meta.totalSize,
            });
        }

        if (action === 'append') {
            const serverId = url.searchParams.get('server') ?? '';
            const uploadId = url.searchParams.get('uploadId') ?? '';
            const offset = Number(url.searchParams.get('offset') ?? '-1');

            const access = await authorizeFile(request, serverId, 'upload', '/world');
            if (isDenied(access)) return access.response;

            const chunk = Buffer.from(await request.arrayBuffer());
            const result = await appendWorldChunk({
                uploadId,
                userEmail: access.user.email,
                serverId: access.server.uniqueId,
                offset,
                chunk,
                maxBytes,
            });
            if (!result.ok) {
                return NextResponse.json(
                    {
                        message: result.message,
                        ...(result.receivedBytes !== undefined ? { receivedBytes: result.receivedBytes } : {}),
                    },
                    { status: result.status },
                );
            }
            return NextResponse.json({
                success: true,
                receivedBytes: result.meta.receivedBytes,
                totalSize: result.meta.totalSize,
                complete: result.meta.receivedBytes >= result.meta.totalSize,
            });
        }

        if (action === 'abort') {
            const body = await request.json().catch(() => ({})) as { server?: string; uploadId?: string };
            const serverId = String(body.server ?? '');
            const uploadId = String(body.uploadId ?? '');

            const access = await authorizeFile(request, serverId, 'upload', '/world');
            if (isDenied(access)) return access.response;

            const meta = await readWorldChunkMeta(uploadId);
            if (meta && meta.userEmail === access.user.email && meta.serverId === access.server.uniqueId) {
                await removeWorldChunkUpload(uploadId);
            }
            return NextResponse.json({ success: true });
        }

        return NextResponse.json({ message: 'Unknown chunk upload action.' }, { status: 400 });
    } catch (error) {
        console.error('World chunk upload failed:', error);
        return NextResponse.json(
            { message: error instanceof Error ? error.message : 'Chunk upload failed.' },
            { status: 500 },
        );
    }
}
