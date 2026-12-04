/**
 * Minimal mock of a Synology DSM webapi for smoke-testing the nodes.
 * Asserts the exact request format documented in the official API guide:
 * JSON-quoted string params, JSON-array multi-value params, _sid presence,
 * multipart upload with the file part last, custom headers pass-through,
 * and the reverse-engineered SYNO.CloudSync surface.
 */
const http = require('http');

const SID = 'MOCKSID123';
// File timestamps are fixed at startup so repeated polls see identical events
const T0 = Math.floor(Date.now() / 1000);

function json(res, body) {
	// DSM serves JSON as text/plain in many versions; mimic that quirk
	res.writeHead(200, { 'Content-Type': 'text/plain; charset="UTF-8"' });
	res.end(JSON.stringify(body));
}

function fail(res, code) {
	json(res, { success: false, error: { code } });
}

const tasks = {}; // taskid -> {polls}

function handle(req, res, url, params) {
	const api = params.get('api');
	const method = params.get('method');

	if (url.pathname === '/webapi/query.cgi' && api === 'SYNO.API.Info') {
		const data = {
			'SYNO.API.Auth': { path: 'auth.cgi', minVersion: 1, maxVersion: 7 },
		};
		for (const name of [
			'Info', 'List', 'Search', 'VirtualFolder', 'Favorite', 'Thumb', 'DirSize', 'MD5',
			'CheckPermission', 'Upload', 'Download', 'Sharing', 'CreateFolder', 'Rename',
			'CopyMove', 'Delete', 'Extract', 'Compress', 'BackgroundTask',
		]) {
			data[`SYNO.FileStation.${name}`] = { path: 'entry.cgi', minVersion: 1, maxVersion: ['Sharing', 'CheckPermission', 'CopyMove', 'Compress', 'BackgroundTask'].includes(name) ? 3 : 2 };
		}
		data['SYNO.CloudSync'] = { path: 'entry.cgi', minVersion: 1, maxVersion: 1 };
		return json(res, { success: true, data });
	}

	if (url.pathname === '/webapi/auth.cgi' && api === 'SYNO.API.Auth') {
		if (method === 'login') {
			if (params.get('account') !== 'testuser' || params.get('passwd') !== 'testpass') return fail(res, 400);
			if (params.get('session') !== 'FileStation') return fail(res, 400);
			if (params.get('format') !== 'sid') return fail(res, 400);
			if (params.get('version') !== '6') return fail(res, 104);
			return json(res, { success: true, data: { sid: SID } });
		}
		if (method === 'logout') {
			if (params.get('_sid') !== SID) return fail(res, 119);
			return json(res, { success: true });
		}
	}

	if (url.pathname !== '/webapi/entry.cgi') return fail(res, 102);
	if (params.get('_sid') !== SID) return fail(res, 119);

	if (api === 'SYNO.FileStation.Info' && method === 'get') {
		return json(res, {
			success: true,
			data: {
				hostname: 'MOCKNAS',
				is_manager: true,
				support_sharing: true,
				// echoes the custom header back so the smoke test can assert it
				echoHeader: req.headers['x-smoke-echo'] ?? null,
			},
		});
	}

	if (api === 'SYNO.FileStation.List') {
		if (method === 'list_share') {
			if (params.get('limit') !== '0') return fail(res, 400); // smoke test uses returnAll
			return json(res, { success: true, data: { total: 1, offset: 0, shares: [{ isdir: true, name: 'photo', path: '/photo' }] } });
		}
		if (method === 'list') {
			// folder_path must be a JSON-quoted string per the guide examples
			if (params.get('folder_path') !== '"/photo/vacation"') return fail(res, 408);
			if (params.get('pattern') !== '"*.jpg"') return fail(res, 400);
			return json(res, { success: true, data: { total: 1, offset: 0, files: [{ isdir: false, name: 'a.jpg', path: '/photo/vacation/a.jpg' }] } });
		}
		if (method === 'getinfo') {
			// path must be a JSON array
			const p = params.get('path');
			if (!p.startsWith('["') || !p.endsWith('"]')) return fail(res, 408);
			const parsed = JSON.parse(p)[0];
			// real DSM reports unknown getinfo paths as a per-file error, not a top-level one
			if (parsed.startsWith('/Volumes/') || parsed.startsWith('/volume1/')) {
				return json(res, { success: true, data: { files: [{ code: 408, path: parsed }] } });
			}
			return json(res, { success: true, data: { files: [{ isdir: false, name: parsed.split('/').pop(), path: parsed, additional: { size: 42 } }] } });
		}
	}

	if (api === 'SYNO.FileStation.Download' && method === 'download') {
		if (params.get('mode') !== '"download"') return fail(res, 400);
		const content = Buffer.from('FILE-CONTENT-OK');
		res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': content.length });
		return res.end(content);
	}

	if (api === 'SYNO.FileStation.CopyMove') {
		if (method === 'start') {
			if (params.get('path') !== '["/photo/a, b.jpg"]') return fail(res, 408); // comma-in-name path must survive
			if (params.get('dest_folder_path') !== '"/backup"') return fail(res, 400);
			if (params.get('remove_src') !== 'false') return fail(res, 400);
			if (params.get('overwrite') !== 'true') return fail(res, 400);
			tasks.copy1 = { polls: 0 };
			return json(res, { success: true, data: { taskid: 'copy1' } });
		}
		if (method === 'status') {
			if (params.get('taskid') !== '"copy1"') return fail(res, 599);
			tasks.copy1.polls++;
			const finished = tasks.copy1.polls >= 2;
			return json(res, { success: true, data: { finished, progress: finished ? 1 : 0.5, path: '/photo/a, b.jpg', dest_folder_path: '/backup' } });
		}
	}

	if (api === 'SYNO.FileStation.Search') {
		if (method === 'start') {
			// trigger smoke tests watch /watched (no pattern)
			if (params.get('folder_path') === '["/watched"]') {
				if (params.get('recursive') !== 'true') return fail(res, 400);
				if (params.get('filetype') !== '"file"') return fail(res, 400);
				return json(res, { success: true, data: { taskid: 'trig1' } });
			}
			if (params.get('folder_path') !== '["/photo"]') return fail(res, 408);
			if (params.get('pattern') !== '"holiday"') return fail(res, 400);
			tasks.search1 = { polls: 0, cleaned: false };
			return json(res, { success: true, data: { taskid: 'search1' } });
		}
		if (method === 'list') {
			if (params.get('taskid') === '"trig1"') {
				const limit = params.get('limit');
				if (limit === '0') {
					return json(res, { success: true, data: { finished: true, total: 2, offset: 0, files: [] } });
				}
				// a.txt: old file recently modified (an "update"); b.txt: fresh creation
				const files = [
					{ isdir: false, name: 'a.txt', path: '/watched/a.txt', additional: { size: 1, time: { mtime: T0 - 50, crtime: T0 - 3600, atime: T0, ctime: T0 } } },
					{ isdir: false, name: 'b.txt', path: '/watched/b.txt', additional: { size: 2, time: { mtime: T0 - 30, crtime: T0 - 30, atime: T0, ctime: T0 } } },
				];
				return json(res, { success: true, data: { finished: true, total: 2, offset: 0, files } });
			}
			if (params.get('taskid') !== '"search1"') return fail(res, 599);
			const limit = params.get('limit');
			tasks.search1.polls++;
			if (limit === '0') {
				return json(res, { success: true, data: { finished: tasks.search1.polls >= 2, total: 1, offset: 0, files: [] } });
			}
			if (limit !== '-1') return fail(res, 400); // returnAll must use -1
			return json(res, { success: true, data: { finished: true, total: 1, offset: 0, files: [{ isdir: false, name: 'holiday.jpg', path: '/photo/holiday.jpg' }] } });
		}
		if (method === 'clean') {
			const cleaned = params.get('taskid');
			if (cleaned === '["trig1"]') return json(res, { success: true });
			if (cleaned !== '["search1"]') return fail(res, 599);
			tasks.search1.cleaned = true;
			return json(res, { success: true });
		}
	}

	if (api === 'SYNO.FileStation.Sharing') {
		if (method === 'create') {
			if (params.get('path') !== '"/photo/holiday.jpg"') return fail(res, 408);
			if (params.get('date_expired') !== '"2026-12-31"') return fail(res, 400);
			return json(res, { success: true, data: { links: [{ error: 0, id: 'abc123', url: 'http://mock/fbsharing/abc123', path: '/photo/holiday.jpg' }] } });
		}
	}

	if (api === 'SYNO.FileStation.CheckPermission' && method === 'write') {
		const p = params.get('path');
		if (p === '"/photo/readonly"') return fail(res, 407); // operation not permitted
		if (p === '"/gone-session"') return fail(res, 106); // session timeout: must NOT read as writable:false
		return json(res, { success: true });
	}

	if (api === 'SYNO.FileStation.Thumb' && method === 'get') {
		res.writeHead(404, { 'Content-Type': 'text/html' });
		return res.end('Not Found');
	}

	if (api === 'SYNO.FileStation.VirtualFolder' && method === 'list') {
		if (params.get('type') !== '"cifs"') return fail(res, 400);
		if (params.get('limit') !== '0') return fail(res, 400); // smoke test uses returnAll
		if (params.get('additional') !== '["real_path","volume_status"]') return fail(res, 400);
		return json(res, { success: true, data: { total: 1, offset: 0, folders: [
			{ isdir: true, name: 'remote', path: '/video/remote', additional: { real_path: '/volume1/video/remote', volume_status: { readonly: false } } },
		] } });
	}

	if (api === 'SYNO.FileStation.Delete') {
		if (method === 'start') {
			if (params.get('path') !== '["/photo/old.jpg"]') return fail(res, 408);
			if (params.get('recursive') !== 'true') return fail(res, 400);
			return json(res, { success: true, data: { taskid: 'delete1' } });
		}
		if (method === 'status') {
			if (params.get('taskid') !== '"delete1"') return fail(res, 599);
			return json(res, { success: true, data: { finished: true, path: '/photo/old.jpg' } });
		}
	}

	if (api === 'SYNO.FileStation.Extract' && method === 'list') {
		if (params.get('file_path') !== '"/download/archive.zip"') return fail(res, 408);
		if (params.get('limit') !== '-1') return fail(res, 400); // returnAll must use -1
		const itemId = params.get('item_id');
		if (itemId === null) {
			if (params.has('codepage')) return fail(res, 400);
			return json(res, { success: true, data: { total: 1, items: [{ item_id: 3, name: 'docs', path: 'docs', is_dir: true }] } });
		}
		// item_id is a bare integer, codepage a JSON-quoted string
		if (itemId !== '3') return fail(res, 1405);
		if (params.get('codepage') !== '"ger"') return fail(res, 400);
		return json(res, { success: true, data: { total: 1, items: [{ item_id: 4, name: 'Übersicht.pdf', path: 'docs/Übersicht.pdf', is_dir: false }] } });
	}

	if (api === 'SYNO.CloudSync') {
		if (params.get('version') !== '1') return fail(res, 104);
		if (method === 'list_conn') {
			if (params.get('is_tray') !== 'false') return fail(res, 120);
			if (params.get('group_by') !== '"group_by_user"') return fail(res, 120);
			return json(res, { success: true, data: { conn: [
				{ id: 5, status: 'uptodate', type: 'gd', task_display_name: 'GDrive', unfinished_files: 0 },
				{ id: 7, status: 'syncing', type: 'db', task_display_name: 'Dropbox', unfinished_files: 12 },
			], is_pause: false, total: 2 } });
		}
		if (method === 'get_connection_setting') {
			if (params.get('connection_id') !== '5') return fail(res, 120);
			return json(res, { success: true, data: { task_name: 'GDrive', max_upload_speed: 0, is_enabled_schedule: false } });
		}
		if (method === 'get_property') {
			if (params.get('connection_id') !== '5') return fail(res, 120);
			return json(res, { success: true, data: { type: 'gd', quota_used: 123, quota_total: 1000 } });
		}
		if (method === 'pause' || method === 'resume') {
			// connection_id must be a bare integer when present, absent for "all"
			if (params.has('connection_id') && params.get('connection_id') !== '5') return fail(res, 120);
			return json(res, { success: true });
		}
		if (method === 'get_log') {
			if (params.get('connection_id') !== '5') return fail(res, 120);
			const allLogs = [
				{ file_name: 'a.jpg', action: 2, log_level: 0, time: T0 - 300 },
				{ file_name: 'b.jpg', action: 1, log_level: 0, time: T0 - 200 },
				{ file_name: 'c.jpg', action: 2, log_level: 2, time: T0 - 100 },
			];
			const offset = Number(params.get('offset'));
			// cap pages at 2 entries to exercise the client-side pagination loop
			const limit = Math.min(Number(params.get('limit')), 2);
			return json(res, { success: true, data: { items: allLogs.slice(offset, offset + limit), total: allLogs.length } });
		}
		if (method === 'list_sess') {
			if (params.get('connection_id') !== '5') return fail(res, 120);
			return json(res, { success: true, data: { sess: [
				{ sess_id: 11, sync_status: 'uptodate', local_sync_path: '/backup/gdrive', remote_sync_path: '/', sync_direction: 'BIDIRECTION' },
			] } });
		}
		if (method === 'unlink_session') {
			if (params.get('connection_id') !== '5' || params.get('session_id') !== '11') return fail(res, 120);
			return json(res, { success: true });
		}
		if (method === 'get_config') {
			return json(res, { success: true, data: { admin_mode: 'enable', worker_count: 3, log_count: 20000 } });
		}
		if (method === 'get_recently_change') {
			return json(res, { success: true, data: { items: [{ file_name: 'c.jpg', session_id: 11 }] } });
		}
	}

	return fail(res, 103);
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://localhost');
	if (req.method === 'GET') {
		return handle(req, res, url, url.searchParams);
	}
	// POST: upload (multipart): only _sid travels in the query string
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const body = Buffer.concat(chunks);
		const contentType = req.headers['content-type'] ?? '';
		if (!contentType.startsWith('multipart/form-data')) {
			return fail(res, 101);
		}
		if (url.searchParams.get('_sid') !== SID) return fail(res, 119);
		const boundary = contentType.split('boundary=')[1];
		const text = body.toString('latin1');
		const rawParts = text.split(`--${boundary}`).slice(1, -1);
		const fields = {};
		let filePartIndex = -1;
		let fileContent = null;
		rawParts.forEach((part, index) => {
			const headerEnd = part.indexOf('\r\n\r\n');
			const headers = part.slice(0, headerEnd);
			const value = part.slice(headerEnd + 4, part.length - 2); // strip trailing \r\n
			const nameMatch = /name="([^"]+)"/.exec(headers);
			if (headers.includes('filename=')) {
				filePartIndex = index;
				fileContent = value;
				// headers were decoded as latin1 to keep bytes intact; the filename
				// itself is raw UTF-8 bytes (same as browsers send)
				fields.__filename = Buffer.from(/filename="([^"]+)"/.exec(headers)[1], 'latin1').toString('utf8');
			} else if (nameMatch) {
				fields[nameMatch[1]] = value;
			}
		});
		if (fields.api !== 'SYNO.FileStation.Upload' || fields.method !== 'upload') return fail(res, 101);
		// when the smoke test sends a custom header, it must arrive alongside the multipart headers
		if (req.headers['x-smoke-expect-echo'] === 'yes' && req.headers['x-smoke-echo'] !== 'hdr-ok') return fail(res, 101);
		if (filePartIndex !== rawParts.length - 1) return fail(res, 1802); // file part must be LAST
		if (fields.path !== '/photo/uploads') return fail(res, 408); // multipart values are raw, not JSON-quoted
		if (fields.create_parents !== 'true') return fail(res, 400);
		if (fields.__filename !== 'report é.pdf') return fail(res, 1802);
		if (fileContent !== 'PDFDATA') return fail(res, 1800);
		return json(res, { success: true });
	});
});

module.exports = { server };
