/**
 * Puts an uploaded world into a server's folder.
 *
 * The archive is extracted into a temporary folder first and looked at (analyze.ts); only the files that belong
 * to a world are copied, so an uploaded zip cannot drop jars, scripts or configuration into the server.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StreamingZipReader } from '@/lib/server/backups/zipReader';
import serverStorage from '@/lib/server/storage';
import { getServerType } from '@/lib/data/itzg/serverTypes';
import { analyzeWorldFolder, judgeWorld, type WorldInfo, type WorldJudgement } from './analyze';
import {
    buildPlayerUuidRemap,
    detectServerUuidMode,
    extractSingleplayerPlayerDat,
    parseIdentityJson,
    parsePlayerDataFilePath,
    readLocalIdentityEntries,
    remapPlayerDataFilePath,
    rewritePlayerDataBuffer,
    type UuidMode,
} from './playerData';

/** Files and folders of a world. Anything else in the archive is left out */
const WORLD_ENTRIES = new Set([
    'level.dat', 'level.dat_old', 'icon.png', 'region', 'entities', 'poi', 'data', 'playerdata', 'stats', 'advancements',
    'dim-1', 'dim1', 'dimensions', 'datapacks', 'generated', 'raids', 'uid.dat', 'players',
]);

const MAX_FILES = 300_000;
export const MAX_WORLD_MB = Number(process.env.MAX_WORLD_UPLOAD_MB) || 4096;

export interface ExtractedWorld {
    dir: string;
    info: WorldInfo;
    cleanup: () => Promise<void>;
}

/** Resolves a zip entry name strictly inside `root`, normalizing Windows backslashes and blocking zip-slip traversal. */
function resolveExtractedEntryPath(root: string, entryName: string): string | null {
    if (!entryName || entryName.includes('\0')) return null;
    const parts = entryName
        .replace(/\\/g, '/')
        .split('/')
        .filter(part => part !== '' && part !== '.');
    if (parts.length === 0 || parts.includes('..')) return null;
    // Strip Windows drive letters like "C:" if an archive accidentally included one
    if (/^[a-zA-Z]:$/.test(parts[0])) return null;
    const resolvedRoot = path.resolve(root);
    const absolute = path.resolve(resolvedRoot, ...parts);
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return absolute.startsWith(prefix) ? absolute : null;
}

/** Extracts a zip into a temporary folder using our pure-Node streaming ZIP/ZIP64 reader and analyses it. */
export async function extractWorldZip(zipPath: string): Promise<ExtractedWorld> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mms-world-'));
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    try {
        const stat = await fs.stat(zipPath);
        if (stat.size > MAX_WORLD_MB * 1024 * 1024) throw new Error(`The world is larger than ${MAX_WORLD_MB} MB.`);
        const reader = await StreamingZipReader.open(zipPath);
        let extractedCount = 0;
        for (const entry of reader.entries) {
            if (entry.isDirectory) continue;
            const target = resolveExtractedEntryPath(dir, entry.name);
            if (!target) continue;
            extractedCount += 1;
            if (extractedCount > MAX_FILES) {
                throw new Error('This world archive has too many files.');
            }
            await reader.extractEntryToFile(entry, target);
        }
        return { dir, info: await analyzeWorldFolder(dir), cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

export interface InstallOptions {
    /** Storage path of the server folder */
    serverFolder: string;
    serverType: string;
    serverVersion: string;
    /** The user confirmed that a downgrade is unsupported */
    acknowledgeDowngrade?: boolean;
    /** Active proxy forwarding mode on the target server (if linked to a proxy) */
    proxyForwarding?: string | null;
    /** Whether the linked proxy runs in online mode (defaults to true) */
    proxyOnlineMode?: boolean | null;
    /** Explicit online-mode override from server config/properties when available */
    serverOnlineMode?: boolean | null;
}

export interface PlayerDataRemapSummary {
    mode: UuidMode;
    remappedPlayers: number;
    remappedFiles: number;
    extractedSingleplayer: boolean;
    names: string[];
    notes: string[];
}

export interface InstallResult {
    installed: boolean;
    judgement?: WorldJudgement;
    files: number;
    skipped: string[];
    /** Where the world that was there before went, when there was one */
    previous?: string;
    /** Summary of UUID remapping applied so players keep inventories, stats, advancements, etc. */
    playerRemap?: PlayerDataRemapSummary;
    error?: string;
}

async function listFiles(root: string, relative = ''): Promise<{ files: string[]; skipped: string[] }> {
    const files: string[] = [];
    const skipped: string[] = [];
    const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
    for (const entry of entries) {
        const next = relative ? `${relative}/${entry.name}` : entry.name;
        // Links in an archive could point anywhere on this machine
        if (entry.isSymbolicLink()) { skipped.push(next); continue; }
        if (entry.isDirectory()) {
            const inner = await listFiles(root, next);
            files.push(...inner.files);
            skipped.push(...inner.skipped);
        } else if (entry.isFile()) {
            files.push(next);
        }
    }
    return { files, skipped };
}

/** Checks, then installs the world found in an extracted archive */
export async function installWorld(extracted: ExtractedWorld, options: InstallOptions): Promise<InstallResult> {
    const { info } = extracted;
    const judgement = judgeWorld(info, options.serverVersion);
    const result: InstallResult = { installed: false, judgement, files: 0, skipped: [] };

    if (judgement.status === 'blocked') return { ...result, error: judgement.message };
    if (judgement.requiresAcknowledgement && !options.acknowledgeDowngrade) {
        return { ...result, error: 'Downgrading a world is not supported. Confirm that you understand this to continue.' };
    }

    const worldRoot = path.join(extracted.dir, info.folder);
    const top = await fs.readdir(worldRoot, { withFileTypes: true });
    const wanted = top.filter(entry => WORLD_ENTRIES.has(entry.name.toLowerCase()) && !entry.isSymbolicLink());
    result.skipped.push(...top.filter(entry => !wanted.includes(entry)).map(entry => entry.name));

    // Bukkit based servers keep the Nether and the End in their own folders, up to the 26.1 layout
    const bukkit = getServerType(options.serverType)?.family === 'bukkit';
    const split = bukkit && info.era !== 'new';

    const plan: Array<{ from: string; to: string }> = [];
    let count = 0;
    for (const entry of wanted) {
        const lower = entry.name.toLowerCase();
        const base = entry.name;
        const target = split && lower === 'dim-1' ? `world_nether/DIM-1`
            : split && lower === 'dim1' ? `world_the_end/DIM1`
            : `world/${base}`;
        if (entry.isDirectory()) {
            const { files, skipped } = await listFiles(worldRoot, base);
            result.skipped.push(...skipped);
            for (const file of files) plan.push({ from: file, to: `${target}/${file.slice(base.length + 1)}` });
        } else {
            plan.push({ from: base, to: target });
        }
        count = plan.length;
        if (count > MAX_FILES) return { ...result, error: 'This world has too many files.' };
    }
    if (plan.length === 0) return { ...result, error: 'The archive has no world files in it.' };

    // Read target server's identity files and existing playerdata UUIDs BEFORE moving the old world to backups
    const targetIdentities: Array<{ name: string; uuid: string }> = [];
    for (const fileName of ['usercache.json', 'ops.json', 'whitelist.json']) {
        try {
            const raw = (await serverStorage.getFileContents(`${options.serverFolder}/${fileName}`)).toString('utf8');
            targetIdentities.push(...parseIdentityJson(raw));
        } catch {
            // Optional file may not exist yet
        }
    }

    let serverOnlineMode = options.serverOnlineMode ?? null;
    if (serverOnlineMode === null) {
        try {
            const props = (await serverStorage.getFileContents(`${options.serverFolder}/server.properties`)).toString('utf8');
            const m = /^online-mode\s*=\s*(true|false)\s*$/im.exec(props);
            if (m) serverOnlineMode = m[1].toLowerCase() === 'true';
        } catch {
            // Properties may not exist yet on a fresh server
        }
    }

    const existingUuids: string[] = [];
    for (const dir of ['world/playerdata', 'world/players/data']) {
        try {
            const entries = await serverStorage.getDirectoryContents(`${options.serverFolder}/${dir}`);
            for (const entry of entries) {
                const parsed = parsePlayerDataFilePath(`${dir}/${entry.basename}`);
                if (parsed) existingUuids.push(parsed.uuid);
            }
        } catch {
            // Optional directory
        }
    }

    const targetUuidMode = detectServerUuidMode({
        onlineMode: serverOnlineMode,
        proxyForwarding: options.proxyForwarding,
        proxyOnlineMode: options.proxyOnlineMode,
        existingUuids,
    });

    // Also inspect any usercache/ops/whitelist inside the uploaded archive (read-only)
    const archiveIdentities = await readLocalIdentityEntries([worldRoot, extracted.dir]);
    const knownIdentities = [...archiveIdentities, ...targetIdentities];

    // Check singleplayer host player inside level.dat (Data.Player) so their data carries into multiplayer
    const levelDatEntry = plan.find(item => item.to.toLowerCase() === 'world/level.dat');
    let singleplayerDat: { uuid: string; buffer: Buffer } | null = null;
    if (levelDatEntry) {
        const levelDatBuf = await fs.readFile(path.join(worldRoot, levelDatEntry.from)).catch(() => null);
        if (levelDatBuf) {
            singleplayerDat = await extractSingleplayerPlayerDat(levelDatBuf);
        }
    }

    // Collect every UUID found across ALL UUID-named files in the archive (playerdata, players/data, stats, advancements, plugins)
    const sourceUuids = new Set<string>();
    const datPathsByUuid = new Map<string, string>();
    for (const item of plan) {
        const parsed = parsePlayerDataFilePath(item.to);
        if (!parsed) continue;
        sourceUuids.add(parsed.uuid);
        if ((parsed.ext === '.dat' || parsed.ext === '.dat_old') && !datPathsByUuid.has(parsed.uuid)) {
            datPathsByUuid.set(parsed.uuid, item.from);
        }
    }
    if (singleplayerDat) sourceUuids.add(singleplayerDat.uuid);

    const remapPlan = await buildPlayerUuidRemap({
        sourceUuids: [...sourceUuids],
        targetMode: targetUuidMode,
        knownIdentities,
        readSourceDat: async (uuid) => {
            const from = datPathsByUuid.get(uuid);
            if (from) return fs.readFile(path.join(worldRoot, from)).catch(() => null);
            if (singleplayerDat && singleplayerDat.uuid === uuid) return singleplayerDat.buffer;
            return null;
        },
    });

    // The world that is there now is kept, so nothing is lost when the import turns out to be a mistake
    const existing = ['world', 'world_nether', 'world_the_end'];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupRoot = `${options.serverFolder}/backups/before-world-import-${stamp}`;
    for (const name of existing) {
        if (!(await serverStorage.exists(`${options.serverFolder}/${name}`))) continue;
        const entries = await serverStorage.getDirectoryContents(`${options.serverFolder}/${name}`).catch(() => []);
        if (entries.length === 0) continue;
        try { await serverStorage.createDirectory(`${options.serverFolder}/backups`); } catch { /* exists */ }
        try { await serverStorage.createDirectory(backupRoot); } catch { /* exists */ }
        await serverStorage.moveDirectory(`${options.serverFolder}/${name}`, `${backupRoot}/${name}`);
        result.previous = backupRoot;
    }

    const made = new Set<string>();
    const ensureFolder = async (folder: string) => {
        if (made.has(folder)) return;
        const parts = folder.split('/');
        for (let i = 1; i <= parts.length; i++) {
            const partial = parts.slice(0, i).join('/');
            if (made.has(partial)) continue;
            try { await serverStorage.createDirectory(`${options.serverFolder}/${partial}`); } catch { /* exists */ }
            made.add(partial);
        }
    };

    const writtenPaths = new Set<string>();
    let remappedFiles = 0;

    for (const item of plan) {
        const buf = await fs.readFile(path.join(worldRoot, item.from));
        await ensureFolder(item.to.split('/').slice(0, -1).join('/'));
        await serverStorage.uploadFile(`${options.serverFolder}/${item.to}`, buf, true);
        writtenPaths.add(item.to.toLowerCase());
        result.files++;

        // Write a UUID-matched alias alongside the original file so players keep ALL UUID-keyed data
        // (inventory, ender chest, position, XP, spawn, stats, advancements, plugin files) without losing originals
        const parsed = parsePlayerDataFilePath(item.to);
        if (parsed && remapPlan.remap.has(parsed.uuid)) {
            const newUuid = remapPlan.remap.get(parsed.uuid) as string;
            const remappedTo = remapPlayerDataFilePath(item.to, parsed.uuid, newUuid);
            if (remappedTo !== item.to && !writtenPaths.has(remappedTo.toLowerCase())) {
                const remappedBuf = await rewritePlayerDataBuffer(parsed.ext, buf, newUuid, remapPlan.remap);
                await ensureFolder(remappedTo.split('/').slice(0, -1).join('/'));
                await serverStorage.uploadFile(`${options.serverFolder}/${remappedTo}`, remappedBuf, true);
                writtenPaths.add(remappedTo.toLowerCase());
                result.files++;
                remappedFiles++;
            }
        }
    }

    // Materialize singleplayer host Data.Player as a standalone playerdata file if missing
    let extractedSingleplayer = false;
    if (singleplayerDat) {
        const playerDir = info.era === 'new' ? 'world/players/data' : 'world/playerdata';
        const directTarget = `${playerDir}/${singleplayerDat.uuid}.dat`;
        if (!writtenPaths.has(directTarget.toLowerCase())) {
            await ensureFolder(playerDir);
            await serverStorage.uploadFile(`${options.serverFolder}/${directTarget}`, singleplayerDat.buffer, true);
            writtenPaths.add(directTarget.toLowerCase());
            result.files++;
            extractedSingleplayer = true;
        }
        const remappedUuid = remapPlan.remap.get(singleplayerDat.uuid);
        if (remappedUuid) {
            const remappedTarget = `${playerDir}/${remappedUuid}.dat`;
            if (!writtenPaths.has(remappedTarget.toLowerCase())) {
                const remappedBuf = await rewritePlayerDataBuffer('.dat', singleplayerDat.buffer, remappedUuid, remapPlan.remap);
                await ensureFolder(playerDir);
                await serverStorage.uploadFile(`${options.serverFolder}/${remappedTarget}`, remappedBuf, true);
                writtenPaths.add(remappedTarget.toLowerCase());
                result.files++;
                remappedFiles++;
                extractedSingleplayer = true;
            }
        }
    }

    result.playerRemap = {
        mode: targetUuidMode,
        remappedPlayers: remapPlan.remap.size,
        remappedFiles,
        extractedSingleplayer,
        names: [...remapPlan.remap.keys()].map(uuid => remapPlan.usernames.get(uuid) ?? uuid),
        notes: remapPlan.notes,
    };
    result.installed = true;
    return result;
}
