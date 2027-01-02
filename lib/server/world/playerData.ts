import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';

export type UuidMode = 'online' | 'offline';

const UUID_PATTERN = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i;
const COMPACT_UUID_PATTERN = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i;

export function normalizeUuid(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    if (UUID_PATTERN.test(trimmed)) return trimmed;
    const m = COMPACT_UUID_PATTERN.exec(trimmed);
    return m ? `${m[1]}-${m[2]}-${m[3]}-${m[4]}-${m[5]}` : null;
}

export function uuidVersion(uuid: string): number | null {
    const norm = normalizeUuid(uuid);
    if (!norm) return null;
    const nibble = Number.parseInt(norm[14], 16);
    return Number.isFinite(nibble) ? nibble : null;
}

/** Computes Minecraft's exact offline-mode UUIDv3 (Java `UUID.nameUUIDFromBytes("OfflinePlayer:<username>")`). */
export function offlineUuidForUsername(username: string): string {
    const hash = crypto.createHash('md5').update(`OfflinePlayer:${username}`, 'utf8').digest();
    hash[6] = (hash[6] & 0x0f) | 0x30; // UUID version 3
    hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = hash.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Converts a UUID string into Minecraft's 4 signed 32-bit big-endian integers. */
export function uuidToIntArray(uuid: string): [number, number, number, number] {
    const clean = (normalizeUuid(uuid) ?? '').replace(/-/g, '');
    if (clean.length !== 32) {
        throw new Error(`Invalid UUID: ${uuid}`);
    }
    const buf = Buffer.from(clean, 'hex');
    return [
        buf.readInt32BE(0),
        buf.readInt32BE(4),
        buf.readInt32BE(8),
        buf.readInt32BE(12),
    ];
}

/** Converts Minecraft's 4 signed 32-bit big-endian integers back into a lowercase UUID string. */
export function intArrayToUuid(arr: unknown): string | null {
    if (!Array.isArray(arr) || arr.length !== 4) return null;
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 4; i += 1) {
        const val = arr[i];
        if (typeof val !== 'number' || !Number.isFinite(val)) return null;
        buf.writeInt32BE(val | 0, i * 4);
    }
    const hex = buf.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Determines whether the target server expects online (v4) or offline (v3) player UUIDs.
 * - If existing playerdata files on the target server are exclusively v3 offline UUIDs, treat as `'offline'`
 *   (ground truth: that is what joining players actually receive on this server right now).
 * - If active proxy forwarding is enabled (`modern`, `legacy`, `bungeeguard`), follow the proxy's `onlineMode`
 *   (defaults to `'online'`).
 * - Otherwise follow `server.properties` `online-mode` (defaults to `'online'`).
 */
export function detectServerUuidMode(input: {
    onlineMode?: boolean | null;
    proxyForwarding?: string | null;
    proxyOnlineMode?: boolean | null;
    existingUuids?: string[];
}): UuidMode {
    const existing = (input.existingUuids ?? []).map(normalizeUuid).filter((u): u is string => Boolean(u));
    const v3Count = existing.filter(u => uuidVersion(u) === 3).length;
    const v4Count = existing.filter(u => uuidVersion(u) === 4).length;

    if (v3Count > 0 && v4Count === 0) {
        return 'offline';
    }

    const fwd = String(input.proxyForwarding ?? '').trim().toLowerCase();
    if (fwd === 'modern' || fwd === 'legacy' || fwd === 'bungeeguard') {
        return input.proxyOnlineMode === false ? 'offline' : 'online';
    }

    if (typeof input.onlineMode === 'boolean') {
        return input.onlineMode ? 'online' : 'offline';
    }

    if (v4Count > 0 && v3Count === 0) return 'online';
    return 'online';
}

/** Parses `username -> uuid` and `uuid -> username` mappings from usercache.json / ops.json / whitelist.json text. */
export function parseIdentityJson(text: string): Array<{ name: string; uuid: string }> {
    try {
        const parsed = JSON.parse(text) as unknown;
        if (!Array.isArray(parsed)) return [];
        const out: Array<{ name: string; uuid: string }> = [];
        for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as { name?: unknown; uuid?: unknown };
            if (typeof rec.name !== 'string' || !rec.name.trim()) continue;
            const uuid = normalizeUuid(rec.uuid);
            if (uuid) out.push({ name: rec.name.trim(), uuid });
        }
        return out;
    } catch {
        return [];
    }
}

/** Extracts `bukkit.lastKnownName` or `Paper.LastKnownName` (and optional `UUID`) from a player `.dat` buffer. */
export async function readPlayerDatIdentity(buffer: Buffer): Promise<{ name?: string; uuid?: string }> {
    try {
        const { parsed } = await nbt.parse(buffer);
        const root = nbt.simplify(parsed) as Record<string, unknown>;
        const bukkit = root.bukkit && typeof root.bukkit === 'object' ? (root.bukkit as Record<string, unknown>) : null;
        const paper = root.Paper && typeof root.Paper === 'object' ? (root.Paper as Record<string, unknown>) : null;
        const name =
            (typeof bukkit?.lastKnownName === 'string' && bukkit.lastKnownName.trim()) ||
            (typeof paper?.LastKnownName === 'string' && paper.LastKnownName.trim()) ||
            undefined;
        const uuid = intArrayToUuid(root.UUID) ?? undefined;
        return { name, uuid };
    } catch {
        return {};
    }
}

/** Safely rewrites the root `UUID` intArray tag inside a player `.dat` buffer; falls back to original bytes on error. */
export async function rewritePlayerDatUuid(buffer: Buffer, newUuid: string): Promise<Buffer> {
    try {
        const { parsed, type } = await nbt.parse(buffer);
        const rootValue = parsed.value as Record<string, { type: string; value: unknown } | undefined>;
        if (!rootValue || typeof rootValue !== 'object') return buffer;
        rootValue.UUID = {
            type: 'intArray',
            value: uuidToIntArray(newUuid),
        };
        const raw = nbt.writeUncompressed(parsed, type);
        return gzipSync(raw);
    } catch {
        return buffer;
    }
}

/**
 * If a singleplayer `level.dat` contains a `Data.Player` compound, serializes it as a standalone
 * player `.dat` buffer (with its UUID extracted) so the host player keeps their inventory in multiplayer.
 */
export async function extractSingleplayerPlayerDat(levelDatBuffer: Buffer): Promise<{ uuid: string; buffer: Buffer } | null> {
    try {
        const { parsed, type } = await nbt.parse(levelDatBuffer);
        const rootValue = parsed.value as Record<string, { type: string; value?: Record<string, { type: string; value?: unknown }> } | undefined>;
        const dataTag = rootValue?.Data;
        const playerTag = dataTag?.value?.Player;
        if (!playerTag || playerTag.type !== 'compound' || !playerTag.value) return null;

        const playerFields = playerTag.value as Record<string, { type: string; value?: unknown }>;
        const uuidTag = playerFields.UUID;
        const uuid = uuidTag?.type === 'intArray' ? intArrayToUuid(uuidTag.value) : null;
        if (!uuid) return null;

        const standalone = {
            name: '',
            type: 'compound' as const,
            value: playerTag.value,
        };
        const raw = nbt.writeUncompressed(standalone as unknown as Parameters<typeof nbt.writeUncompressed>[0], type);
        return { uuid, buffer: gzipSync(raw) };
    } catch {
        return null;
    }
}

/** Looks up a player's username from Mojang's public session server by online UUIDv4 (best-effort). */
export async function lookupOnlineUsername(uuid: string): Promise<string | undefined> {
    const norm = normalizeUuid(uuid);
    if (!norm || uuidVersion(norm) !== 4) return undefined;
    try {
        const res = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${norm.replace(/-/g, '')}`, {
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return undefined;
        const body = (await res.json()) as { name?: unknown };
        return typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    } catch {
        return undefined;
    }
}

/** Looks up a player's online UUIDv4 from Mojang's public profile API by username (best-effort). */
export async function lookupOnlineUuid(username: string): Promise<string | undefined> {
    if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return undefined;
    try {
        const res = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(username)}`, {
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return undefined;
        const body = (await res.json()) as { id?: unknown };
        return normalizeUuid(body.id) ?? undefined;
    } catch {
        return undefined;
    }
}

export interface PlayerRemapPlan {
    targetMode: UuidMode;
    /** Maps source UUID -> target UUID (only contains entries where source !== target). */
    remap: Map<string, string>;
    /** Maps source UUID -> resolved username for clear logging/notifications. */
    usernames: Map<string, string>;
    notes: string[];
}

/** Reads optional identity JSON files (`usercache.json`, `ops.json`, `whitelist.json`) from local directories. */
export async function readLocalIdentityEntries(dirs: string[]): Promise<Array<{ name: string; uuid: string }>> {
    const out: Array<{ name: string; uuid: string }> = [];
    const seenFiles = new Set<string>();
    for (const dir of dirs) {
        const resolved = path.resolve(/*turbopackIgnore: true*/ dir);
        for (const fileName of ['usercache.json', 'ops.json', 'whitelist.json']) {
            const full = path.join(/*turbopackIgnore: true*/ resolved, fileName);
            if (seenFiles.has(full)) continue;
            seenFiles.add(full);
            try {
                const text = await fs.readFile(/*turbopackIgnore: true*/ full, 'utf8');
                out.push(...parseIdentityJson(text));
            } catch {
                // Missing optional file
            }
        }
    }
    return out;
}

/**
 * Builds a complete `oldUuid -> newUuid` alias map matching `targetMode` (`online` v4 or `offline` v3).
 * Uses local identity sources first (`usercache.json`, `ops.json`, `whitelist.json`, `.dat` NBT metadata),
 * then falls back to Mojang's public API only when needed.
 */
export async function buildPlayerUuidRemap(input: {
    sourceUuids: string[];
    targetMode: UuidMode;
    knownIdentities: Array<{ name: string; uuid: string }>;
    readSourceDat?: (uuid: string) => Promise<Buffer | null>;
    enableMojangLookup?: boolean;
}): Promise<PlayerRemapPlan> {
    const uuidToName = new Map<string, string>();
    const onlineNameToUuid = new Map<string, string>();

    for (const entry of input.knownIdentities) {
        const norm = normalizeUuid(entry.uuid);
        if (!norm) continue;
        uuidToName.set(norm, entry.name);
        if (uuidVersion(norm) === 4) {
            onlineNameToUuid.set(entry.name.toLowerCase(), norm);
        }
    }

    const remap = new Map<string, string>();
    const usernames = new Map<string, string>();
    const notes: string[] = [];
    const uniqueUuids = [...new Set(input.sourceUuids.map(normalizeUuid).filter((u): u is string => Boolean(u)))];

    for (const srcUuid of uniqueUuids) {
        const ver = uuidVersion(srcUuid);
        if (input.targetMode === 'offline' && ver !== 3) {
            let name = uuidToName.get(srcUuid);
            if (!name && input.readSourceDat) {
                const buf = await input.readSourceDat(srcUuid).catch(() => null);
                if (buf) name = (await readPlayerDatIdentity(buf)).name;
            }
            if (!name && input.enableMojangLookup !== false && ver === 4) {
                name = await lookupOnlineUsername(srcUuid);
            }
            if (name) {
                const targetUuid = offlineUuidForUsername(name);
                usernames.set(srcUuid, name);
                if (targetUuid !== srcUuid) {
                    remap.set(srcUuid, targetUuid);
                }
            } else {
                notes.push(`Could not resolve username for online UUID ${srcUuid}`);
            }
        } else if (input.targetMode === 'online' && ver === 3) {
            let name = uuidToName.get(srcUuid);
            if (!name && input.readSourceDat) {
                const buf = await input.readSourceDat(srcUuid).catch(() => null);
                if (buf) name = (await readPlayerDatIdentity(buf)).name;
            }
            if (name) {
                usernames.set(srcUuid, name);
                let targetUuid = onlineNameToUuid.get(name.toLowerCase());
                if (!targetUuid && input.enableMojangLookup !== false) {
                    targetUuid = await lookupOnlineUuid(name);
                }
                if (targetUuid && targetUuid !== srcUuid) {
                    remap.set(srcUuid, targetUuid);
                }
            } else {
                notes.push(`Could not resolve username for offline UUID ${srcUuid}`);
            }
        }
    }

    return {
        targetMode: input.targetMode,
        remap,
        usernames,
        notes,
    };
}

/** Matches any player-keyed relative path anywhere inside a world folder (e.g. playerdata/<uuid>.dat, players/data/<uuid>.dat_old, stats/<uuid>.json, advancements/<uuid>.json, plugin per-UUID files). */
export function parsePlayerDataFilePath(relPath: string): { dir: string; uuid: string; ext: string } | null {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const slash = normalized.lastIndexOf('/');
    const dir = slash >= 0 ? normalized.slice(0, slash) : '';
    const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    const dashed = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.[^/]+)$/i.exec(base);
    if (dashed) {
        return { dir, uuid: dashed[1].toLowerCase(), ext: dashed[2].toLowerCase() };
    }
    const compact = /^([0-9a-f]{32})(\.[^/]+)$/i.exec(base);
    if (compact) {
        const uuid = normalizeUuid(compact[1]);
        if (uuid) return { dir, uuid, ext: compact[2].toLowerCase() };
    }
    return null;
}

/** Replaces the UUID in a file path (preserving dashed vs compact UUID formatting and directory). */
export function remapPlayerDataFilePath(relPath: string, oldUuid: string, newUuid: string): string {
    const normalized = relPath.replace(/\\/g, '/');
    const slash = normalized.lastIndexOf('/');
    const prefix = slash >= 0 ? normalized.slice(0, slash + 1) : '';
    const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    const oldNorm = normalizeUuid(oldUuid);
    const newNorm = normalizeUuid(newUuid);
    if (!oldNorm || !newNorm) return relPath;
    if (base.toLowerCase().startsWith(oldNorm)) {
        return `${prefix}${newNorm}${base.slice(oldNorm.length)}`;
    }
    const oldCompact = oldNorm.replace(/-/g, '');
    const newCompact = newNorm.replace(/-/g, '');
    if (base.toLowerCase().startsWith(oldCompact)) {
        return `${prefix}${newCompact}${base.slice(oldCompact.length)}`;
    }
    return relPath;
}

/** Rewrites dashed and compact UUID references inside a JSON file buffer using `remap`. */
export function rewriteUuidReferencesInJson(buffer: Buffer, remap: Map<string, string>): Buffer {
    if (remap.size === 0) return buffer;
    try {
        let text = buffer.toString('utf8');
        let changed = false;
        for (const [oldUuid, newUuid] of remap.entries()) {
            const oldNorm = normalizeUuid(oldUuid);
            const newNorm = normalizeUuid(newUuid);
            if (!oldNorm || !newNorm) continue;
            const dashedRe = new RegExp(oldNorm, 'gi');
            if (dashedRe.test(text)) {
                text = text.replace(dashedRe, newNorm);
                changed = true;
            }
            const oldCompact = oldNorm.replace(/-/g, '');
            const newCompact = newNorm.replace(/-/g, '');
            const compactRe = new RegExp(`\\b${oldCompact}\\b`, 'gi');
            if (compactRe.test(text)) {
                text = text.replace(compactRe, newCompact);
                changed = true;
            }
        }
        return changed ? Buffer.from(text, 'utf8') : buffer;
    } catch {
        return buffer;
    }
}

/**
 * Applies UUID rewriting to an imported file buffer based on its extension:
 *   - `.dat` / `.dat_old` inside player data folders: updates root `UUID` intArray tag safely
 *   - `.json`: replaces any dashed/compact old UUID references found inside the JSON
 */
export async function rewritePlayerDataBuffer(
    ext: string,
    buffer: Buffer,
    newUuid: string,
    remap: Map<string, string>,
): Promise<Buffer> {
    if (ext === '.dat' || ext === '.dat_old') {
        return rewritePlayerDatUuid(buffer, newUuid);
    }
    if (ext === '.json') {
        return rewriteUuidReferencesInJson(buffer, remap);
    }
    return buffer;
}
