import { NextRequest, NextResponse } from 'next/server';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import portainer from '@/lib/server/portainer';
import { getContainerName } from '@/lib/server/containerNames';
import { authorizeFile, isDenied } from '@/lib/server/fileAccess';
import { extractWorldZip, installWorld, MAX_WORLD_MB } from '@/lib/server/world/install';
import { DOWNGRADE_WARNING, judgeWorld } from '@/lib/server/world/analyze';
import { getWorldChunkPaths, readWorldChunkMeta, removeWorldChunkUpload } from '@/lib/server/world/chunkUpload';
import { listProxies } from '@/lib/server/network/service';
import { parseBungeeYaml, parseVelocityToml } from '@/lib/server/network/parse';
import serverStorage from '@/lib/server/storage';

async function resolveProxyUuidOptions(server: { network?: { forwarding?: string; links?: Array<{ proxyId?: string }> } }) {
    const proxyForwarding = server.network?.forwarding ?? null;
    let proxyOnlineMode: boolean | null = null;
    const firstProxyId = server.network?.links?.[0]?.proxyId;
    if (firstProxyId) {
        const proxies = await listProxies().catch(() => []);
        const matched = proxies.find(p => p.id === firstProxyId);
        if (matched?.configPath) {
            try {
                const raw = (await serverStorage.getFileContents(matched.configPath)).toString('utf8');
                proxyOnlineMode = matched.kind === 'velocity'
                    ? parseVelocityToml(raw).onlineMode
                    : parseBungeeYaml(raw).onlineMode;
            } catch {
                // Default to online mode when proxy forwarding is configured but config cannot be read
            }
        }
    }
    return { proxyForwarding, proxyOnlineMode };
}

function formatRemapMessage(remap?: { mode: 'online' | 'offline'; remappedPlayers: number; remappedFiles: number; extractedSingleplayer: boolean }): string {
    if (!remap) return '';
    const parts: string[] = [];
    if (remap.remappedPlayers > 0) {
        parts.push(`Matched ${remap.remappedPlayers} player(s) (${remap.remappedFiles} UUID file(s)) to ${remap.mode} mode (originals kept).`);
    }
    if (remap.extractedSingleplayer) {
        parts.push('Imported singleplayer host data into multiplayer playerdata.');
    }
    return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

/**
 * POST /api/server/world
 * Supports either:
 *   - JSON:      { server, uploadId, checkOnly?, acknowledgeDowngrade? } (after /api/server/world/chunk)
 *   - Multipart: server, file (a .zip), checkOnly?, acknowledgeDowngrade?
 * Replaces the world of a stopped server. The old world is moved to backups/. Needs the uploads toggle of the
 * server (administrators always may), a version the server can load, and for a downgrade the acknowledgement.
 */
export async function POST(request: NextRequest) {
    let temp: string | null = null;
    let uploadedChunkId: string | null = null;
    let keepChunkFile = false;

    try {
        const contentType = request.headers.get('content-type') ?? '';
        let serverId = '';
        let checkOnly = false;
        let acknowledgeDowngrade = false;
        let zipPath = '';

        if (contentType.includes('application/json')) {
            const body = await request.json().catch(() => ({})) as {
                server?: string;
                uploadId?: string;
                checkOnly?: boolean;
                acknowledgeDowngrade?: boolean;
            };
            serverId = String(body.server ?? '');
            checkOnly = body.checkOnly === true;
            acknowledgeDowngrade = body.acknowledgeDowngrade === true;
            const uploadId = String(body.uploadId ?? '');

            const access = await authorizeFile(request, serverId, 'upload', '/world');
            if (isDenied(access)) return access.response;

            const meta = await readWorldChunkMeta(uploadId);
            const paths = getWorldChunkPaths(uploadId);
            if (!meta || !paths) {
                return NextResponse.json({ message: 'Uploaded world session was not found or expired. Please upload the zip again.' }, { status: 404 });
            }
            if (meta.userEmail !== access.user.email || meta.serverId !== access.server.uniqueId) {
                return NextResponse.json({ message: 'Upload session does not belong to this server.' }, { status: 403 });
            }
            if (meta.receivedBytes !== meta.totalSize) {
                return NextResponse.json({ message: 'World upload is incomplete. Please try uploading again.' }, { status: 409 });
            }

            if (!checkOnly) {
                try {
                    const container = await portainer.getContainerByIdentifier(getContainerName(access.server));
                    if (container && container.State === 'running') {
                        return NextResponse.json({ message: 'Stop the server before replacing its world.' }, { status: 409 });
                    }
                } catch {
                    // Docker not reachable: the replacement itself only touches files
                }
            }

            zipPath = paths.partPath;
            uploadedChunkId = uploadId;
            keepChunkFile = checkOnly;

            const extracted = await extractWorldZip(zipPath);
            try {
                if (checkOnly) {
                    const config = (access.server.serverConfig ?? {}) as { version?: string };
                    const { info } = extracted;
                    const judgement = judgeWorld(info, String(config.version ?? 'LATEST'));
                    return NextResponse.json({
                        success: true,
                        checked: true,
                        uploadId,
                        judgement,
                        found: info.found,
                        levelName: info.levelName,
                        versionName: info.versionName,
                        downgradeWarning: judgement.status === 'downgrade' ? DOWNGRADE_WARNING : undefined,
                    });
                }
                const config = (access.server.serverConfig ?? {}) as { serverType?: string; version?: string; onlineMode?: boolean };
                const proxyOpts = await resolveProxyUuidOptions(access.server);
                const result = await installWorld(extracted, {
                    serverFolder: access.base,
                    serverType: String(config.serverType ?? ''),
                    serverVersion: String(config.version ?? 'LATEST'),
                    acknowledgeDowngrade,
                    proxyForwarding: proxyOpts.proxyForwarding,
                    proxyOnlineMode: proxyOpts.proxyOnlineMode,
                    serverOnlineMode: typeof config.onlineMode === 'boolean' ? config.onlineMode : null,
                });
                if (!result.installed) {
                    // Keep chunk file if user only needs to tick downgrade acknowledgement
                    if (result.judgement?.requiresAcknowledgement && !acknowledgeDowngrade) {
                        keepChunkFile = true;
                    }
                    return NextResponse.json(
                        { success: false, message: result.error, judgement: result.judgement },
                        { status: result.judgement?.status === 'blocked' ? 422 : 409 },
                    );
                }
                return NextResponse.json({
                    success: true,
                    message: `World imported (${result.files} files).${result.previous ? ' The previous world was moved to backups.' : ''}${formatRemapMessage(result.playerRemap)}`,
                    judgement: result.judgement,
                    playerRemap: result.playerRemap,
                    previous: result.previous ? result.previous.slice(access.base.length) : undefined,
                });
            } finally {
                await extracted.cleanup();
            }
        }

        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file === 'string') return NextResponse.json({ message: 'No world was sent.' }, { status: 400 });
        if (!/\.zip$/i.test(file.name)) return NextResponse.json({ message: 'Zip the world folder and upload the .zip file.' }, { status: 400 });
        if (file.size > MAX_WORLD_MB * 1024 * 1024) return NextResponse.json({ message: `The world is larger than ${MAX_WORLD_MB} MB.` }, { status: 413 });

        serverId = String(form.get('server') ?? '');
        checkOnly = form.get('checkOnly') === 'true';
        acknowledgeDowngrade = form.get('acknowledgeDowngrade') === 'true';

        const access = await authorizeFile(request, serverId, 'upload', '/world');
        if (isDenied(access)) return access.response;

        // A running server keeps its world open
        try {
            const container = await portainer.getContainerByIdentifier(getContainerName(access.server));
            if (container && container.State === 'running') {
                return NextResponse.json({ message: 'Stop the server before replacing its world.' }, { status: 409 });
            }
        } catch {
            // Docker not reachable: the replacement itself only touches files
        }

        temp = path.join(os.tmpdir(), `mms-world-upload-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`);
        await pipeline(
            Readable.fromWeb(file.stream() as unknown as WebReadableStream<Uint8Array>),
            createWriteStream(temp),
        );

        const extracted = await extractWorldZip(temp);
        try {
            if (checkOnly) {
                // Only look: say whether the world fits, without touching the server
                const config = (access.server.serverConfig ?? {}) as { version?: string };
                const { info } = extracted;
                const judgement = judgeWorld(info, String(config.version ?? 'LATEST'));
                return NextResponse.json({
                    success: true, checked: true, judgement, found: info.found, levelName: info.levelName, versionName: info.versionName,
                    downgradeWarning: judgement.status === 'downgrade' ? DOWNGRADE_WARNING : undefined,
                });
            }
            const config = (access.server.serverConfig ?? {}) as { serverType?: string; version?: string; onlineMode?: boolean };
            const proxyOpts = await resolveProxyUuidOptions(access.server);
            const result = await installWorld(extracted, {
                serverFolder: access.base,
                serverType: String(config.serverType ?? ''),
                serverVersion: String(config.version ?? 'LATEST'),
                acknowledgeDowngrade,
                proxyForwarding: proxyOpts.proxyForwarding,
                proxyOnlineMode: proxyOpts.proxyOnlineMode,
                serverOnlineMode: typeof config.onlineMode === 'boolean' ? config.onlineMode : null,
            });
            if (!result.installed) {
                return NextResponse.json({ success: false, message: result.error, judgement: result.judgement }, { status: result.judgement?.status === 'blocked' ? 422 : 409 });
            }
            return NextResponse.json({
                success: true,
                message: `World imported (${result.files} files).${result.previous ? ' The previous world was moved to backups.' : ''}${formatRemapMessage(result.playerRemap)}`,
                judgement: result.judgement,
                playerRemap: result.playerRemap,
                previous: result.previous ? result.previous.slice(access.base.length) : undefined,
            });
        } finally {
            await extracted.cleanup();
        }
    } catch (error) {
        console.error('World import failed:', error);
        return NextResponse.json({ message: error instanceof Error ? error.message : 'The world could not be imported.' }, { status: 500 });
    } finally {
        if (temp) await fs.rm(temp, { force: true }).catch(() => undefined);
        if (uploadedChunkId && !keepChunkFile) {
            await removeWorldChunkUpload(uploadedChunkId).catch(() => undefined);
        }
    }
}
