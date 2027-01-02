#!/usr/bin/env npx tsx

/**
 * Checks world detection, the downgrade rules and the import. Run with: npm run test:world
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import AdmZip from 'adm-zip';
import nbt from 'prismarine-nbt';

function levelDat(version?: string, dataVersion?: number, snapshot = false): Buffer {
    const data: Record<string, nbt.Tags[keyof nbt.Tags]> = { LevelName: nbt.string('Test') };
    if (dataVersion !== undefined) data.DataVersion = nbt.int(dataVersion);
    if (version) data.Version = nbt.comp({ Name: nbt.string(version), Snapshot: nbt.byte(snapshot ? 1 : 0) });
    return zlib.gzipSync(nbt.writeUncompressed(nbt.comp({ Data: nbt.comp(data) }) as nbt.NBT, 'big'));
}

async function worldZip(root: string, name: string, files: Record<string, Buffer | string>): Promise<string> {
    const zip = new AdmZip();
    for (const [file, content] of Object.entries(files)) zip.addFile(file, Buffer.isBuffer(content) ? content : Buffer.from(content));
    const target = path.join(root, name);
    zip.writeZip(target);
    return target;
}

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mms-world-test-'));
    const storage = path.join(root, 'storage');
    await fs.mkdir(path.join(storage, 'srv'), { recursive: true });
    process.env.LOCAL_STORAGE_PATH = storage;
    process.env.STORAGE_BACKEND = 'local';

    const { eraOfVersion, judgeWorld, readLevelDat } = await import('../lib/server/world/analyze');
    const { extractWorldZip, installWorld } = await import('../lib/server/world/install');

    console.log('Eras');
    assert.equal(eraOfVersion('1.16.5'), 'legacy');
    assert.equal(eraOfVersion('1.17'), 'modern');
    assert.equal(eraOfVersion('1.21.4'), 'modern');
    assert.equal(eraOfVersion('26.1'), 'new');
    assert.equal(eraOfVersion('26.1.2'), 'new');
    assert.equal(eraOfVersion('LATEST'), 'new');

    console.log('level.dat');
    const info = await readLevelDat(levelDat('1.20.4', 3700));
    assert.deepEqual([info.versionName, info.dataVersion, info.levelName], ['1.20.4', 3700, 'Test']);

    console.log('Judging');
    const world = (version: string | undefined, era: 'legacy' | 'modern' | 'new', snapshot = false) => ({ found: true, era, versionName: version, snapshot, dataVersion: undefined });
    assert.equal(judgeWorld(world('1.20.1', 'modern'), '1.20.1').status, 'ok');
    assert.equal(judgeWorld(world('1.19.4', 'modern'), '1.20.1').status, 'upgrade');
    assert.equal(judgeWorld(world('1.12.2', 'legacy'), '1.20.1').status, 'upgrade');
    const down = judgeWorld(world('1.20.4', 'modern'), '1.19.2');
    assert.equal(down.status, 'downgrade');
    assert.equal(down.requiresAcknowledgement, true);
    assert.match(down.message, /NOT supported/);
    assert.equal(judgeWorld(world('1.18', 'modern'), '1.16.5').status, 'blocked');
    assert.equal(judgeWorld(world('26.1', 'new'), '1.21.4').status, 'blocked');
    assert.equal(judgeWorld(world('26.1.2', 'new'), '26.1').status, 'downgrade');
    assert.equal(judgeWorld(world('1.21.4', 'modern'), '26.1').status, 'upgrade');
    assert.equal(judgeWorld(world('1.16.5', 'legacy'), '1.12.2').status, 'downgrade');
    assert.equal(judgeWorld(world(undefined, 'legacy'), '1.8.9').status, 'upgrade');
    assert.equal(judgeWorld(world('24w14a', 'modern', true), '1.21').status, 'downgrade');
    assert.equal(judgeWorld({ found: false, snapshot: false }, '1.20.1').status, 'blocked');

    console.log('Installing');
    const files = {
        'My World/level.dat': levelDat('1.20.1', 3465),
        'My World/region/r.0.0.mca': 'chunks',
        'My World/DIM-1/region/r.0.0.mca': 'nether',
        'My World/DIM1/region/r.0.0.mca': 'end',
        'My World/playerdata/a.dat': 'p',
        'My World/evil.jar': 'jar',
        'My World/plugins/x.jar': 'jar',
        '__MACOSX/junk': 'x',
    };
    const zip = await worldZip(root, 'world.zip', files);
    const extracted = await extractWorldZip(zip);
    assert.equal(extracted.info.folder, 'My World');
    assert.equal(extracted.info.era, 'modern');
    assert.ok(extracted.info.hasNether && extracted.info.hasEnd);

    // Vanilla keeps the dimensions inside world/
    const vanilla = await installWorld(extracted, { serverFolder: '/srv', serverType: 'fabric', serverVersion: '1.20.1' });
    assert.equal(vanilla.installed, true, vanilla.error ?? "");
    const has = async (p: string) => fs.access(path.join(storage, 'srv', p)).then(() => true, () => false);
    assert.ok(await has('world/level.dat') && await has('world/DIM-1/region/r.0.0.mca') && await has('world/region/r.0.0.mca'));
    assert.ok(!(await has('world/evil.jar')) && !(await has('world/plugins/x.jar')), 'only world files are copied');

    // A second import keeps the first world in backups
    const paper = await installWorld(extracted, { serverFolder: '/srv', serverType: 'paper', serverVersion: '1.20.4' });
    assert.equal(paper.installed, true, paper.error ?? "");
    assert.ok(paper.previous?.includes('/backups/before-world-import-'));
    assert.ok(await has('world_nether/DIM-1/region/r.0.0.mca') && await has('world_the_end/DIM1/region/r.0.0.mca'));
    assert.ok(!(await has('world/DIM-1')), 'Bukkit servers keep the Nether in its own folder');

    // Downgrade needs the acknowledgement, a blocked version never works
    const refused = await installWorld(extracted, { serverFolder: '/srv2', serverType: 'paper', serverVersion: '1.19.2' });
    assert.equal(refused.installed, false);
    assert.match(refused.error ?? '', /not supported/);
    const accepted = await installWorld(extracted, { serverFolder: '/srv2', serverType: 'paper', serverVersion: '1.19.2', acknowledgeDowngrade: true });
    assert.equal(accepted.installed, true, accepted.error ?? "");
    const blocked = await installWorld(extracted, { serverFolder: '/srv3', serverType: 'paper', serverVersion: '1.16.5', acknowledgeDowngrade: true });
    assert.equal(blocked.installed, false);
    assert.equal(blocked.judgement?.status, 'blocked');
    await extracted.cleanup();

    // Not a world
    const junk = await worldZip(root, 'junk.zip', { 'readme.txt': 'hi' });
    const notWorld = await extractWorldZip(junk);
    assert.equal(notWorld.info.found, false);
    await notWorld.cleanup();

    // Chunked world upload helper checks
    console.log('Chunked upload');
    const {
        initWorldChunkUpload,
        appendWorldChunk,
        readWorldChunkMeta,
        getWorldChunkPaths,
        removeWorldChunkUpload,
        isValidUploadId,
    } = await import('../lib/server/world/chunkUpload');
    assert.equal(isValidUploadId('../evil'), false);
    assert.equal(getWorldChunkPaths('../evil'), null);
    const meta = await initWorldChunkUpload({
        userEmail: 'tester@example.com',
        serverId: 'srv-1',
        fileName: 'world.zip',
        totalSize: 11,
        maxBytes: 1024,
    });
    assert.equal(isValidUploadId(meta.uploadId), true);
    const badOffset = await appendWorldChunk({
        uploadId: meta.uploadId,
        userEmail: 'tester@example.com',
        serverId: 'srv-1',
        offset: 5,
        chunk: Buffer.from('hello '),
        maxBytes: 1024,
    });
    assert.equal(badOffset.ok, false);
    if (!badOffset.ok) assert.equal(badOffset.status, 409);
    const badOwner = await appendWorldChunk({
        uploadId: meta.uploadId,
        userEmail: 'other@example.com',
        serverId: 'srv-1',
        offset: 0,
        chunk: Buffer.from('hello '),
        maxBytes: 1024,
    });
    assert.equal(badOwner.ok, false);
    if (!badOwner.ok) assert.equal(badOwner.status, 403);
    const c1 = await appendWorldChunk({
        uploadId: meta.uploadId,
        userEmail: 'tester@example.com',
        serverId: 'srv-1',
        offset: 0,
        chunk: Buffer.from('hello '),
        maxBytes: 1024,
    });
    assert.equal(c1.ok, true);
    const c2 = await appendWorldChunk({
        uploadId: meta.uploadId,
        userEmail: 'tester@example.com',
        serverId: 'srv-1',
        offset: 6,
        chunk: Buffer.from('world'),
        maxBytes: 1024,
    });
    assert.equal(c2.ok, true);
    const paths = getWorldChunkPaths(meta.uploadId)!;
    assert.equal((await fs.readFile(paths.partPath)).toString('utf8'), 'hello world');
    assert.equal((await readWorldChunkMeta(meta.uploadId))?.receivedBytes, 11);
    await removeWorldChunkUpload(meta.uploadId);
    assert.equal(await readWorldChunkMeta(meta.uploadId), null);

    // Player UUID mapping & singleplayer Data.Player extraction checks
    console.log('Player UUID remapping');
    const {
        offlineUuidForUsername,
        uuidVersion,
        uuidToIntArray,
        intArrayToUuid,
        detectServerUuidMode,
        parsePlayerDataFilePath,
        remapPlayerDataFilePath,
        rewriteUuidReferencesInJson,
        rewritePlayerDatUuid,
        extractSingleplayerPlayerDat,
        buildPlayerUuidRemap,
    } = await import('../lib/server/world/playerData');

    // Known Minecraft offline UUIDv3 for "Steve" (Java UUID.nameUUIDFromBytes("OfflinePlayer:Steve"))
    const steveOffline = offlineUuidForUsername('Steve');
    assert.equal(steveOffline, '5627dd98-e6be-3c21-b8a8-e92344183641');
    assert.equal(uuidVersion(steveOffline), 3);
    assert.equal(uuidVersion('46edebbb-6958-4a8b-bc67-778234d18b23'), 4);
    assert.equal(intArrayToUuid(uuidToIntArray(steveOffline)), steveOffline);

    // Server UUID mode detection
    assert.equal(detectServerUuidMode({ onlineMode: false, proxyForwarding: 'none' }), 'offline');
    assert.equal(detectServerUuidMode({ onlineMode: true, proxyForwarding: 'none' }), 'online');
    assert.equal(detectServerUuidMode({ onlineMode: false, proxyForwarding: 'modern', proxyOnlineMode: true }), 'online');
    assert.equal(detectServerUuidMode({ onlineMode: false, proxyForwarding: 'modern', proxyOnlineMode: false }), 'offline');
    assert.equal(detectServerUuidMode({ onlineMode: false, proxyForwarding: 'modern', existingUuids: [steveOffline] }), 'offline');

    // Path parsing & remapping across playerdata, 26.x players/data, stats, advancements, and plugin folders
    assert.deepEqual(parsePlayerDataFilePath('world/playerdata/46edebbb-6958-4a8b-bc67-778234d18b23.dat'), {
        dir: 'world/playerdata',
        uuid: '46edebbb-6958-4a8b-bc67-778234d18b23',
        ext: '.dat',
    });
    assert.deepEqual(parsePlayerDataFilePath('world/players/stats/46edebbb-6958-4a8b-bc67-778234d18b23.json'), {
        dir: 'world/players/stats',
        uuid: '46edebbb-6958-4a8b-bc67-778234d18b23',
        ext: '.json',
    });
    assert.deepEqual(parsePlayerDataFilePath('world/data/plugin/46edebbb69584a8bbc67778234d18b23.json'), {
        dir: 'world/data/plugin',
        uuid: '46edebbb-6958-4a8b-bc67-778234d18b23',
        ext: '.json',
    });
    assert.equal(
        remapPlayerDataFilePath('world/players/data/46edebbb-6958-4a8b-bc67-778234d18b23.dat_old', '46edebbb-6958-4a8b-bc67-778234d18b23', steveOffline),
        `world/players/data/${steveOffline}.dat_old`,
    );

    // JSON UUID reference rewriting (dashed + compact)
    const onlineSteve = '8667ba71-b85a-4004-af54-457a9734eed7';
    const jsonBuf = Buffer.from(JSON.stringify({ owner: onlineSteve, compact: onlineSteve.replace(/-/g, '') }));
    const rewrittenJson = JSON.parse(rewriteUuidReferencesInJson(jsonBuf, new Map([[onlineSteve, steveOffline]])).toString('utf8'));
    assert.equal(rewrittenJson.owner, steveOffline);
    assert.equal(rewrittenJson.compact, steveOffline.replace(/-/g, ''));

    // Singleplayer Data.Player extraction + NBT UUID rewriting
    const spLevel = zlib.gzipSync(nbt.writeUncompressed({
        type: 'compound',
        name: '',
        value: {
            Data: {
                type: 'compound',
                value: {
                    LevelName: { type: 'string', value: 'Singleplayer' },
                    Player: {
                        type: 'compound',
                        value: {
                            UUID: { type: 'intArray', value: uuidToIntArray(onlineSteve) },
                            XpLevel: { type: 'int', value: 42 },
                        },
                    },
                },
            },
        },
    } as Parameters<typeof nbt.writeUncompressed>[0]));
    const extractedSp = await extractSingleplayerPlayerDat(spLevel);
    assert.ok(extractedSp, 'singleplayer Data.Player should be extracted');
    assert.equal(extractedSp?.uuid, onlineSteve);
    const rewrittenDat = await rewritePlayerDatUuid(extractedSp!.buffer, steveOffline);
    const reparsed = nbt.simplify((await nbt.parse(rewrittenDat)).parsed) as { UUID: number[]; XpLevel: number };
    assert.equal(intArrayToUuid(reparsed.UUID), steveOffline);
    assert.equal(reparsed.XpLevel, 42);

    // End-to-end remap plan (local identity, no network needed)
    const plan = await buildPlayerUuidRemap({
        sourceUuids: [onlineSteve],
        targetMode: 'offline',
        knownIdentities: [{ name: 'Steve', uuid: onlineSteve }],
        enableMojangLookup: false,
    });
    assert.equal(plan.remap.get(onlineSteve), steveOffline);
    assert.equal(plan.usernames.get(onlineSteve), 'Steve');

    await fs.rm(root, { recursive: true, force: true });
    console.log('All world checks passed');
}

main().catch(error => { console.error(error); process.exit(1); });
