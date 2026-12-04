/**
 * End-to-end smoke test: runs the COMPILED nodes (dist/) against the in-process
 * mock DSM server with a faithful stub of the n8n execution context.
 *
 * Build first, then run:  npm run build && npm run test:smoke
 */
const path = require('path');
const { Readable } = require('stream');

const { server } = require('./mock-dsm.js');

const PROJ = path.join(__dirname, '..', '..');
const { SynologyFileStation } = require(
	path.join(PROJ, 'dist/nodes/SynologyFileStation/SynologyFileStation.node.js'),
);
const { SynologyFileStationTrigger } = require(
	path.join(PROJ, 'dist/nodes/SynologyFileStationTrigger/SynologyFileStationTrigger.node.js'),
);
const { SynologyCloudSync } = require(
	path.join(PROJ, 'dist/nodes/SynologyCloudSync/SynologyCloudSync.node.js'),
);

let PORT;

async function httpRequest(options) {
	const url = new URL(options.url);
	for (const [k, v] of Object.entries(options.qs ?? {})) {
		url.searchParams.set(k, String(v));
	}
	const fetchOptions = { method: options.method ?? 'GET', headers: options.headers ?? {} };
	if (options.body !== undefined) fetchOptions.body = options.body;
	const response = await fetch(url, fetchOptions);
	if (response.status >= 400 && !options.ignoreHttpStatusErrors) {
		throw new Error(`Request failed with status code ${response.status}`);
	}
	const buffer = Buffer.from(await response.arrayBuffer());
	const contentType = response.headers.get('content-type') ?? '';
	let body;
	if (options.encoding === 'arraybuffer') body = buffer;
	else if (options.encoding === 'stream') body = Readable.from(buffer);
	else if (contentType.includes('application/json')) body = JSON.parse(buffer.toString('utf8'));
	else body = buffer.toString('utf8'); // n8n returns text/plain bodies as strings
	if (options.returnFullResponse) {
		return { body, headers: Object.fromEntries(response.headers.entries()), statusCode: response.status };
	}
	return body;
}

async function toBuffer(input) {
	if (Buffer.isBuffer(input)) return input;
	const chunks = [];
	for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks);
}

function makeContext(params, items, credExtra = {}) {
	return {
		getInputData: () => items,
		getNodeParameter: (name, _i, def) => {
			if (name in params) return params[name];
			if (def !== undefined) return def;
			throw new Error(`missing parameter: ${name}`);
		},
		getCredentials: async () => ({
			baseUrl: `http://127.0.0.1:${PORT}/`,
			username: 'testuser',
			password: 'testpass',
			ignoreSslIssues: false,
			...credExtra,
		}),
		getNode: () => ({ name: 'Synology', type: 'synologyFileStation', typeVersion: 1 }),
		continueOnFail: () => false,
		helpers: {
			httpRequest,
			returnJsonArray: (data) => (Array.isArray(data) ? data.map((json) => ({ json })) : [{ json: data }]),
			constructExecutionMetaData: (items_, { itemData }) => items_.map((it) => ({ ...it, pairedItem: itemData })),
			prepareBinaryData: async (input, fileName, mimeType) => ({
				data: (await toBuffer(input)).toString('base64'),
				fileName,
				mimeType: mimeType ?? 'application/octet-stream',
			}),
			assertBinaryData: (i, prop) => {
				const bin = items[i]?.binary?.[prop];
				if (!bin) throw new Error(`no binary data in property ${prop}`);
				return bin;
			},
			getBinaryDataBuffer: async (i, prop) => Buffer.from(items[i].binary[prop].data, 'base64'),
		},
	};
}

function assert(cond, label) {
	if (!cond) throw new Error(`ASSERTION FAILED: ${label}`);
	console.log(`  ok: ${label}`);
}

async function run(label, params, items = [{ json: {} }], credExtra = {}) {
	console.log(`\n== ${label}`);
	const node = new SynologyFileStation();
	const ctx = makeContext(params, items, credExtra);
	const [out] = await node.execute.call(ctx);
	return out;
}

(async () => {
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	PORT = server.address().port;

	// 1. utility.getInfo
	{
		const out = await run('utility.getInfo', { resource: 'utility', operation: 'getInfo' });
		assert(out[0].json.hostname === 'MOCKNAS', 'hostname returned');
		assert(out[0].json.echoHeader === null, 'no custom header sent by default');
	}

	// 2. folder.listShares returnAll
	{
		const out = await run('folder.listShares', {
			resource: 'folder', operation: 'listShares', returnAll: true, options: {},
		});
		assert(out.length === 1 && out[0].json.path === '/photo', 'one share listed');
	}

	// 3. folder.getAll with pattern
	{
		const out = await run('folder.getAll', {
			resource: 'folder', operation: 'getAll', folderPath: '/photo/vacation',
			returnAll: true, options: { pattern: '*.jpg' },
		});
		assert(out.length === 1 && out[0].json.name === 'a.jpg', 'listed with pattern');
	}

	// 4. file.get
	{
		const out = await run('file.get', {
			resource: 'file', operation: 'get', path: '/photo/vacation/a.jpg', options: {},
		});
		assert(out[0].json.additional.size === 42, 'getinfo additional returned');
	}

	// 5. file.download (getinfo preflight + streamed binary)
	{
		const out = await run('file.download', {
			resource: 'file', operation: 'download', path: '/photo/vacation/a.jpg', binaryPropertyName: 'data',
		});
		const bin = out[0].binary.data;
		assert(Buffer.from(bin.data, 'base64').toString() === 'FILE-CONTENT-OK', 'binary content');
		assert(bin.fileName === 'a.jpg', 'binary file name');
		assert(out[0].pairedItem !== undefined, 'pairedItem set on binary output');
	}

	// 6. file.copy with comma-in-name path, overwrite, polling
	{
		const out = await run('file.copy', {
			resource: 'file', operation: 'copy', path: '/photo/a, b.jpg', destinationFolderPath: '/backup',
			options: { overwrite: 'overwrite', waitForCompletion: true, maxWaitTime: 30 },
		});
		assert(out[0].json.finished === true, 'copy polled to completion');
		assert(out[0].json.success === true, 'copy result carries success flag');
	}

	// 7. search.find returnAll (poll + collect + clean)
	{
		const out = await run('search.find', {
			resource: 'search', operation: 'find', folderPath: '/photo', pattern: 'holiday',
			returnAll: true, filters: {}, options: { maxWaitTime: 30 },
		});
		assert(out.length === 1 && out[0].json.name === 'holiday.jpg', 'search results collected');
	}

	// 8. share.create with expiration
	{
		const out = await run('share.create', {
			resource: 'share', operation: 'create', path: '/photo/holiday.jpg',
			additionalFields: { dateExpired: '2026-12-31' },
		});
		assert(out[0].json.id === 'abc123', 'share link created');
	}

	// 9. file.upload multipart with UTF-8 filename
	{
		const out = await run('file.upload', {
			resource: 'file', operation: 'upload', folderPath: '/photo/uploads',
			binaryPropertyName: 'data', fileName: '', options: {},
		}, [{
			json: {},
			binary: { data: { data: Buffer.from('PDFDATA').toString('base64'), fileName: 'report é.pdf', mimeType: 'application/pdf' } },
		}]);
		assert(out[0].json.success === true, 'upload accepted (file part last, raw values)');
	}

	// 10. checkPermission: 407 → writable:false
	{
		const out = await run('utility.checkPermission (denied)', {
			resource: 'utility', operation: 'checkPermission', path: '/photo/readonly', fileName: 'x.txt', options: {},
		});
		assert(out[0].json.writable === false, 'permission denial maps to writable:false');
	}

	// 11. checkPermission: session error 106 must THROW, not report writable:false
	{
		let threw = false;
		try {
			await run('utility.checkPermission (session error)', {
				resource: 'utility', operation: 'checkPermission', path: '/gone-session', fileName: 'x.txt', options: {},
			});
		} catch (error) {
			threw = true;
			assert(/Session timeout/.test(error.message), 'session error surfaces as failure');
		}
		assert(threw, 'session error is not silently mapped to writable:false');
	}

	// 12. thumbnail 404 → friendly error message
	{
		let threw = false;
		try {
			await run('utility.thumbnail (404)', {
				resource: 'utility', operation: 'thumbnail', path: '/photo/doc.pdf', binaryPropertyName: 'data', options: {},
			});
		} catch (error) {
			threw = true;
			assert(/no thumbnail for this file/.test(error.message), 'friendly thumbnail message');
		}
		assert(threw, 'thumbnail 404 throws');
	}

	// 13. share.update with both password and removePassword → clear error
	{
		let threw = false;
		try {
			await run('share.update (conflict)', {
				resource: 'share', operation: 'update', id: 'abc123',
				updateFields: { password: 'newpass', removePassword: true },
			});
		} catch (error) {
			threw = true;
			assert(/either Password or Remove Password/.test(error.message), 'conflict message');
		}
		assert(threw, 'password conflict throws');
	}

	// 14. custom headers travel with GET requests
	{
		const out = await run('utility.getInfo (custom headers)', {
			resource: 'utility', operation: 'getInfo',
		}, [{ json: {} }], {
			customHeaders: { header: [{ name: 'X-Smoke-Echo', value: 'hdr-ok' }] },
		});
		assert(out[0].json.echoHeader === 'hdr-ok', 'custom header sent on GET requests');
	}

	// 15. custom headers coexist with the multipart upload headers
	{
		const out = await run('file.upload (custom headers)', {
			resource: 'file', operation: 'upload', folderPath: '/photo/uploads',
			binaryPropertyName: 'data', fileName: '', options: {},
		}, [{
			json: {},
			binary: { data: { data: Buffer.from('PDFDATA').toString('base64'), fileName: 'report é.pdf', mimeType: 'application/pdf' } },
		}], {
			customHeaders: { header: [
				{ name: 'X-Smoke-Echo', value: 'hdr-ok' },
				{ name: 'X-Smoke-Expect-Echo', value: 'yes' },
			] },
		});
		assert(out[0].json.success === true, 'upload works with custom headers merged in');
	}

	// 16. path normalization: wrapping quotes + missing leading slash are fixed
	{
		const out = await run('file.get (quoted path)', {
			resource: 'file', operation: 'get', path: "'/photo/vacation/a.jpg'", options: {},
		});
		assert(out[0].json.path === '/photo/vacation/a.jpg', 'wrapping quotes stripped');
	}
	{
		const out = await run('file.get (no leading slash)', {
			resource: 'file', operation: 'get', path: 'photo/vacation/a.jpg', options: {},
		});
		assert(out[0].json.path === '/photo/vacation/a.jpg', 'leading slash added');
	}

	// 17. macOS mount path → per-file 408 enriched with an actionable hint
	{
		let threw = false;
		try {
			await run('file.get (/Volumes path)', {
				resource: 'file', operation: 'get', path: '/Volumes/photo/img.jpg', options: {},
			});
		} catch (error) {
			threw = true;
			const full = `${error.message} ${error.description ?? ''}`;
			assert(/No such file or directory/.test(error.message), 'per-file 408 surfaces');
			assert(/macOS mount path/.test(full), 'hint mentions macOS mount path');
		}
		assert(threw, '/Volumes path fails with hint');
	}

	// 18. Windows path → rejected upfront with a clear message
	{
		let threw = false;
		try {
			await run('file.get (Windows path)', {
				resource: 'file', operation: 'get', path: 'C:\\photos\\img.jpg', options: {},
			});
		} catch (error) {
			threw = true;
			assert(/Windows-style path/.test(error.message), 'clear Windows-path message');
		}
		assert(threw, 'Windows path throws before any request');
	}

	// 19. folder.listMountPoints: JSON-quoted type, returnAll, additional array
	{
		const out = await run('folder.listMountPoints', {
			resource: 'folder', operation: 'listMountPoints', mountType: 'cifs', returnAll: true,
			options: { additional: ['real_path', 'volume_status'] },
		});
		assert(out.length === 1 && out[0].json.path === '/video/remote', 'mount point listed');
		assert(out[0].json.additional.real_path === '/volume1/video/remote', 'additional fields returned');
	}

	// 20. file.delete: output follows the n8n delete convention
	{
		const out = await run('file.delete', {
			resource: 'file', operation: 'delete', path: '/photo/old.jpg', options: { maxWaitTime: 30 },
		});
		assert(out[0].json.deleted === true, 'delete result carries deleted: true');
		assert(out[0].json.success === true && out[0].json.path === '/photo/old.jpg', 'delete result keeps success and path');
	}

	// 21. archive.listContents: root listing sends neither item_id nor codepage
	{
		const out = await run('archive.listContents (root)', {
			resource: 'archive', operation: 'listContents', filePath: '/download/archive.zip',
			returnAll: true, options: {},
		});
		assert(out.length === 1 && out[0].json.item_id === 3, 'archive root listed');
	}

	// 22. archive.listContents: folder item ID and file name encoding
	{
		const out = await run('archive.listContents (folder)', {
			resource: 'archive', operation: 'listContents', filePath: '/download/archive.zip',
			returnAll: true, options: { folderItemId: 3, codepage: 'ger' },
		});
		assert(out.length === 1 && out[0].json.name === 'Übersicht.pdf', 'archive folder listed with code page');
	}

	// ---- Trigger scenarios ----
	const pollOnce = async (label, staticData, params, mode = 'trigger') => {
		console.log(`\n== trigger: ${label}`);
		const node = new SynologyFileStationTrigger();
		const base = makeContext({}, [{ json: {} }]);
		const ctx = {
			...base,
			getNodeParameter: (name, fallback) => (name in params ? params[name] : fallback),
			getWorkflowStaticData: () => staticData,
			getMode: () => mode,
		};
		return await node.poll.call(ctx);
	};
	const triggerParams = {
		event: 'fileCreatedOrUpdated',
		folderPath: '/watched',
		watchSubfolders: true,
		options: {},
	};
	const nowSeconds = Math.floor(Date.now() / 1000);

	// 19. first activation poll: no emission, watermark + seen initialized
	{
		const staticData = {};
		const out = await pollOnce('first activation', staticData, triggerParams);
		assert(out === null, 'first poll emits nothing');
		assert(typeof staticData.watermark === 'number', 'watermark initialized');
		assert(Math.abs(staticData.watermark - nowSeconds) < 30, 'watermark is NAS-clock based');
		assert(Object.keys(staticData.seen).length === 2, 'existing files pre-seeded in seen');
	}

	// 20. createdOrUpdated: both the recently-modified old file and the fresh
	// creation are emitted (union of the crtime and mtime searches)
	const sharedStatic = { watermark: nowSeconds - 60, seen: {} };
	{
		const out = await pollOnce('createdOrUpdated union', sharedStatic, triggerParams);
		assert(out !== null && out[0].length === 2, 'update + creation both emitted');
		assert(sharedStatic.watermark >= nowSeconds - 40, 'watermark advanced with NAS times');
		assert(Object.keys(sharedStatic.seen).length === 2, 'seen recorded');
	}

	// 21. immediate re-poll with the same state: per-path dedup, no duplicates
	{
		const out = await pollOnce('seen dedup', sharedStatic, triggerParams);
		assert(out === null, 'no duplicate emission');
	}

	// 22. fileUpdated: judged on the file's own timestamps: the old file whose
	// mtime moved counts, the brand-new file (crtime == mtime) does not
	{
		const staticData = { watermark: nowSeconds - 60, seen: {} };
		const out = await pollOnce('update semantics', staticData, {
			...triggerParams,
			event: 'fileUpdated',
		});
		assert(out !== null && out[0].length === 1, 'exactly one update emitted');
		assert(out[0][0].json.name === 'a.txt', 'the modified old file is the update');
	}

	// 23. fileCreated: only the fresh file, the old one is outside the window
	{
		const staticData = { watermark: nowSeconds - 60, seen: {} };
		const out = await pollOnce('created semantics', staticData, {
			...triggerParams,
			event: 'fileCreated',
		});
		assert(out !== null && out[0].length === 1, 'exactly one creation emitted');
		assert(out[0][0].json.name === 'b.txt', 'the fresh file is the creation');
	}

	// 24. manual mode: sample data without touching state
	{
		const staticData = {};
		const out = await pollOnce('manual mode', staticData, triggerParams, 'manual');
		assert(out !== null && out[0].length === 2, 'manual mode returns samples');
		assert(staticData.watermark === undefined, 'manual mode does not touch state');
	}

	// ---- Cloud Sync scenarios ----
	const runCloudSync = async (label, params, items = [{ json: {} }]) => {
		console.log(`\n== cloudsync: ${label}`);
		const node = new SynologyCloudSync();
		const ctx = makeContext(params, items);
		const [out] = await node.execute.call(ctx);
		return out;
	};

	// 25. connection.getAll
	{
		const out = await runCloudSync('connection.getAll', {
			resource: 'connection', operation: 'getAll', options: {},
		});
		assert(out.length === 2, 'two connections listed');
		assert(out[1].json.status === 'syncing', 'sync status surfaced');
	}

	// 26. connection.get merges settings and information
	{
		const out = await runCloudSync('connection.get', {
			resource: 'connection', operation: 'get', connectionId: 5,
		});
		assert(out[0].json.settings.task_name === 'GDrive', 'settings returned');
		assert(out[0].json.information.quota_used === 123, 'information returned');
	}

	// 27. connection.pause (single, bare integer id)
	{
		const out = await runCloudSync('connection.pause', {
			resource: 'connection', operation: 'pause', allConnections: false, connectionId: 5,
		});
		assert(out[0].json.success === true && out[0].json.connectionId === 5, 'pause single');
	}

	// 28. connection.resume (all connections, no id sent)
	{
		const out = await runCloudSync('connection.resume all', {
			resource: 'connection', operation: 'resume', allConnections: true,
		});
		assert(out[0].json.all === true, 'resume all');
	}

	// 29. connection.getLogs returnAll paginates (mock caps pages at 2 entries)
	{
		const out = await runCloudSync('connection.getLogs', {
			resource: 'connection', operation: 'getLogs', connectionId: 5, returnAll: true, filters: {},
		});
		assert(out.length === 3, 'all log pages collected');
		assert(out[2].json.file_name === 'c.jpg', 'pages in order');
	}

	// 30. task.getAll
	{
		const out = await runCloudSync('task.getAll', {
			resource: 'task', operation: 'getAll', connectionId: 5,
		});
		assert(out.length === 1 && out[0].json.sess_id === 11, 'sync tasks listed');
	}

	// 31. report.getConfig
	{
		const out = await runCloudSync('report.getConfig', {
			resource: 'report', operation: 'getConfig',
		});
		assert(out[0].json.admin_mode === 'enable', 'package config returned');
	}

	// 32. task.delete: output follows the n8n delete convention
	{
		const out = await runCloudSync('task.delete', {
			resource: 'task', operation: 'delete', connectionId: 5, sessionId: 11,
		});
		assert(out[0].json.deleted === true && out[0].json.sessionId === 11, 'task delete carries deleted: true');
	}

	console.log('\nALL SMOKE TESTS PASSED');
	server.close();
	process.exit(0);
})().catch((error) => {
	console.error(`\nSMOKE TEST FAILED: ${error.message}`);
	console.error(error.stack);
	server.close();
	process.exit(1);
});
