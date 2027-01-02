'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FaCloudUploadAlt } from 'react-icons/fa';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from './WorldUpload.module.scss';
import WorldVerdict from './WorldVerdict';

interface Judgement { status: 'ok' | 'upgrade' | 'downgrade' | 'blocked'; requiresAcknowledgement: boolean; message: string }
interface Check { judgement: Judgement; found?: boolean; levelName?: string; versionName?: string; downgradeWarning?: string; uploadId?: string }

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

async function readJsonResponse<T extends { message?: string; error?: string }>(response: Response, fallback: string): Promise<{ ok: boolean; body: T }> {
    const raw = await response.text();
    let body = {} as T;
    try {
        body = raw ? (JSON.parse(raw) as T) : ({} as T);
    } catch {
        body = {} as T;
    }
    if (!response.ok && !body.message && !body.error) {
        body.message = response.status === 413
            ? 'The upload exceeded the server or proxy upload size limit (HTTP 413).'
            : `${fallback} (HTTP ${response.status}).`;
    }
    if (!body.message && body.error) {
        body.message = body.error;
    }
    return { ok: response.ok, body };
}

/**
 * Replaces the world of a stopped server with an uploaded .zip (uploaded in 16 MB chunks so large worlds
 * pass smoothly through Cloudflare / reverse-proxy size limits). A world from a NEWER version is a downgrade,
 * which Minecraft does not support: a large red warning has to be confirmed before the import is possible.
 * Worlds across 1.17 or 26.1 are refused outright.
 */
export default function WorldUpload({ uniqueId, version, running }: { uniqueId: string; version?: string; running: boolean }) {
    const { showNotification } = useNotifications();
    const [file, setFile] = useState<File | null>(null);
    const [uploadId, setUploadId] = useState<string | null>(null);
    const [check, setCheck] = useState<Check | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [accepted, setAccepted] = useState(false);
    const [busy, setBusy] = useState(false);
    const [statusText, setStatusText] = useState<string | null>(null);
    const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number } | null>(null);
    const [over, setOver] = useState(false);
    const [canUpload, setCanUpload] = useState(false);
    const input = useRef<HTMLInputElement>(null);

    // Whether uploads are on for this server (administrators always may)
    useEffect(() => {
        void fetch(`/api/server/addons?server=${encodeURIComponent(uniqueId)}`).then(r => r.json()).then(b => setCanUpload(b.canUploadFiles === true)).catch(() => setCanUpload(false));
    }, [uniqueId]);

    const abortPreviousUpload = useCallback(async (id: string | null) => {
        if (!id) return;
        await fetch('/api/server/world/chunk?action=abort', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ server: uniqueId, uploadId: id }),
        }).catch(() => undefined);
    }, [uniqueId]);

    const uploadInChunks = async (picked: File): Promise<string> => {
        setStatusText('Starting upload…');
        setUploadProgress({ sent: 0, total: picked.size });

        const initRes = await fetch('/api/server/world/chunk?action=init', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ server: uniqueId, fileName: picked.name, totalSize: picked.size }),
        });
        const init = await readJsonResponse<{ uploadId?: string; chunkSize?: number; message?: string; error?: string }>(initRes, 'Could not start world upload');
        if (!init.ok || !init.body.uploadId) {
            throw new Error(init.body.message ?? 'Could not start world upload.');
        }

        const newUploadId = init.body.uploadId;
        const chunkSize = init.body.chunkSize ?? 16 * 1024 * 1024;
        let offset = 0;

        try {
            while (offset < picked.size) {
                const slice = picked.slice(offset, Math.min(picked.size, offset + chunkSize));
                let sentOk = false;
                let lastErr: Error | null = null;

                for (let attempt = 0; attempt < 3 && !sentOk; attempt += 1) {
                    try {
                        const res = await fetch(
                            `/api/server/world/chunk?action=append&server=${encodeURIComponent(uniqueId)}&uploadId=${encodeURIComponent(newUploadId)}&offset=${offset}`,
                            {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/octet-stream' },
                                body: slice,
                            },
                        );
                        const parsed = await readJsonResponse<{ receivedBytes?: number; message?: string; error?: string }>(res, 'Chunk upload failed');
                        if (res.status === 409 && typeof parsed.body.receivedBytes === 'number') {
                            offset = parsed.body.receivedBytes;
                            setUploadProgress({ sent: offset, total: picked.size });
                            sentOk = true;
                            break;
                        }
                        if (!parsed.ok) {
                            throw new Error(parsed.body.message ?? 'Chunk upload failed.');
                        }
                        offset = parsed.body.receivedBytes ?? (offset + slice.size);
                        setUploadProgress({ sent: offset, total: picked.size });
                        setStatusText(`Uploading world… ${Math.round((offset / Math.max(1, picked.size)) * 100)}%`);
                        sentOk = true;
                    } catch (err) {
                        lastErr = err instanceof Error ? err : new Error('Chunk upload failed.');
                        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
                    }
                }

                if (!sentOk) {
                    throw lastErr ?? new Error('Chunk upload failed.');
                }
            }
            return newUploadId;
        } catch (err) {
            await abortPreviousUpload(newUploadId);
            throw err;
        }
    };

    const pick = async (picked: File | undefined) => {
        if (!picked) return;
        const previousId = uploadId;
        setUploadId(null);
        setFile(picked);
        setCheck(null);
        setError(null);
        setAccepted(false);
        setUploadProgress(null);
        if (previousId) void abortPreviousUpload(previousId);

        if (!/\.zip$/i.test(picked.name)) {
            setError('Zip the world folder and upload the .zip file.');
            return;
        }

        setBusy(true);
        try {
            const newUploadId = await uploadInChunks(picked);
            setStatusText('Checking world archive…');
            const response = await fetch('/api/server/world', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ server: uniqueId, uploadId: newUploadId, checkOnly: true }),
            });
            const { ok, body } = await readJsonResponse<Check & { message?: string; error?: string; success?: boolean }>(response, 'The world check failed');
            if (!ok) {
                await abortPreviousUpload(newUploadId);
                setError(body.message ?? 'The world could not be read.');
            } else {
                setUploadId(newUploadId);
                setCheck(body);
            }
        } catch (err) {
            setError(err instanceof Error && err.message ? err.message : 'The world could not be checked.');
        } finally {
            setBusy(false);
            setStatusText(null);
            setUploadProgress(null);
        }
    };

    const install = async () => {
        if (!file || !uploadId) return;
        setBusy(true);
        setStatusText('Importing world files…');
        try {
            const response = await fetch('/api/server/world', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    server: uniqueId,
                    uploadId,
                    acknowledgeDowngrade: accepted,
                }),
            });
            const { ok, body } = await readJsonResponse<{ message?: string; error?: string; success?: boolean }>(response, 'The world could not be imported');
            showNotification({ type: ok ? 'success' : 'error', title: ok ? 'World imported' : 'Not imported', message: body.message ?? '' });
            if (ok) {
                setFile(null);
                setUploadId(null);
                setCheck(null);
                setAccepted(false);
            }
        } catch {
            showNotification({ type: 'error', title: 'Not imported', message: 'The import failed.' });
        } finally {
            setBusy(false);
            setStatusText(null);
        }
    };

    const status = check?.judgement.status;
    const ready = !!check && !!uploadId && status !== 'blocked' && (status !== 'downgrade' || accepted) && !running && canUpload;
    const uploadPct = uploadProgress && uploadProgress.total > 0
        ? Math.max(0, Math.min(100, Math.round((uploadProgress.sent / uploadProgress.total) * 100)))
        : 0;

    return (
        <div className={styles.wrap}>
            <p className={styles.muted}>Upload a zipped world to replace the current one{version ? ` (this server runs ${version})` : ''}. Large zips are uploaded automatically in 16 MB chunks. The old world is kept in the backups folder. Worlds from before 1.17, from 1.17 to 1.21 and from 26.1 on are different formats, and a world can only be used by a server of the same group.</p>
            {running && <div className={`${styles.notice} ${styles.error}`}>Stop the server before replacing its world.</div>}
            <div
                className={`${styles.drop} ${over ? styles.over : ''} ${canUpload ? '' : styles.locked}`}
                onDragOver={event => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
                onDrop={event => { event.preventDefault(); setOver(false); if (canUpload) void pick(event.dataTransfer.files[0]); }}
                onClick={() => canUpload && input.current?.click()}
            >
                <FaCloudUploadAlt /> {canUpload ? (file ? file.name : 'Drop a world .zip here, or click to pick it') : 'Uploading is switched off for this server. Turn it on in the Files tab.'}
                <input ref={input} type="file" accept=".zip" hidden onChange={event => { void pick(event.target.files?.[0]); event.target.value = ''; }} />
            </div>

            {busy && uploadProgress && (
                <div className={styles.progressWrap} role="status" aria-live="polite">
                    <div className={styles.progressMeta}>
                        <span>{statusText ?? 'Uploading…'}</span>
                        <span>{formatBytes(uploadProgress.sent)} / {formatBytes(uploadProgress.total)} ({uploadPct}%)</span>
                    </div>
                    <div className={styles.progressTrack} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadPct}>
                        <span className={styles.progressFill} style={{ width: `${uploadPct}%` }} />
                    </div>
                </div>
            )}
            {busy && !uploadProgress && <div className={styles.muted}>{statusText ?? 'Working…'}</div>}
            {error && <div className={`${styles.notice} ${styles.error}`}>{error}</div>}

            {check && <WorldVerdict judgement={check.judgement} levelName={check.levelName} accepted={accepted} onAccept={setAccepted} />}

            <div className={styles.row}>
                <button className={`${styles.btn} ${status === 'downgrade' ? styles.red : styles.primary}`} disabled={!ready || busy} onClick={() => void install()}>
                    {status === 'downgrade' ? 'Import anyway' : 'Import world'}
                </button>
            </div>
        </div>
    );
}
