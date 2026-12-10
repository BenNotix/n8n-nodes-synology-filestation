import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import type { SynologySession } from './GenericFunctions';
import { requireSynologyApi, synologyApiRequest, toEpochSeconds } from './GenericFunctions';

export const CLOUD_SYNC_RESOURCES = ['cloudSyncConnection', 'cloudSyncReport', 'cloudSyncTask'];

const CLOUD_SYNC_MISSING =
	'Cloud Sync is not available on this NAS. Install the Cloud Sync package from the DSM Package Center, and make sure the account is allowed to use it';

/** The log API pages at most this many entries per request. */
const LOG_PAGE_SIZE = 200;

/**
 * Read a connection/task ID, coercing expression or AI-agent supplied strings
 * and rejecting the unset default: 0 is never a legitimate Cloud Sync ID, and
 * letting it through would target a wrong object on destructive operations.
 */
function getPositiveId(
	this: IExecuteFunctions,
	parameterName: string,
	displayName: string,
	itemIndex: number,
): number {
	const value = Number(this.getNodeParameter(parameterName, itemIndex));
	if (!Number.isInteger(value) || value <= 0) {
		throw new NodeOperationError(
			this.getNode(),
			`"${displayName}" must be a positive ID. Find it with the Get Many operation.`,
			{ itemIndex },
		);
	}
	return value;
}

async function getConnectionLogs(
	this: IExecuteFunctions,
	session: SynologySession,
	i: number,
): Promise<IDataObject[]> {
	const connectionId = getPositiveId.call(this, 'connectionId', 'Connection ID', i);
	const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
	const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
	const wanted = returnAll
		? Number.POSITIVE_INFINITY
		: (this.getNodeParameter('limit', i, 50) as number);

	const baseParams: IDataObject = { connection_id: connectionId };
	if (typeof filters.keyword === 'string' && filters.keyword !== '') {
		baseParams.keyword = filters.keyword;
	}
	if (typeof filters.dateFrom === 'string' && filters.dateFrom !== '') {
		baseParams.date_from = toEpochSeconds.call(this, filters.dateFrom, i);
	}
	if (typeof filters.dateTo === 'string' && filters.dateTo !== '') {
		baseParams.date_to = toEpochSeconds.call(this, filters.dateTo, i);
	}
	const logLevel = Number(filters.logLevel);
	if (Number.isFinite(logLevel) && logLevel !== -1) {
		baseParams.log_level = logLevel;
	}
	const action = Number(filters.action);
	if (Number.isFinite(action) && action !== -1) {
		baseParams.action = action;
	}

	const logs: IDataObject[] = [];
	let offset = 0;
	for (;;) {
		const pageSize = Math.min(LOG_PAGE_SIZE, wanted - logs.length);
		const page = await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'get_log', {
			...baseParams,
			offset,
			limit: pageSize,
		});
		const entries = (page.items as IDataObject[]) ?? [];
		logs.push(...entries);
		offset += entries.length;
		const total = Number(page.total);
		// The NAS may serve fewer entries than requested: keep going until the
		// reported total is reached; without a usable total, the empty-page
		// guard terminates the loop
		const knownTotal = Number.isFinite(total) ? total : Number.POSITIVE_INFINITY;
		if (logs.length >= wanted || entries.length === 0 || offset >= knownTotal) {
			break;
		}
	}
	return returnAll ? logs : logs.slice(0, wanted);
}

/**
 * Run one Cloud Sync operation. Cloud Sync has no official API documentation:
 * these are the endpoints the DSM web UI uses.
 */
export async function executeCloudSync(
	this: IExecuteFunctions,
	session: SynologySession,
	resource: string,
	operation: string,
	i: number,
): Promise<IDataObject | IDataObject[] | undefined> {
	requireSynologyApi.call(this, session, 'SYNO.CloudSync', CLOUD_SYNC_MISSING);

	if (resource === 'cloudSyncConnection') {
		if (operation === 'delete') {
			const connectionId = getPositiveId.call(this, 'connectionId', 'Connection ID', i);
			await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'unlink_connection', {
				connection_id: connectionId,
			});
			return { deleted: true, success: true, connectionId };
		}
		if (operation === 'get') {
			const connectionId = getPositiveId.call(this, 'connectionId', 'Connection ID', i);
			const settings = await synologyApiRequest.call(
				this,
				session,
				'SYNO.CloudSync',
				'get_connection_setting',
				{ connection_id: connectionId },
			);
			const information = await synologyApiRequest.call(
				this,
				session,
				'SYNO.CloudSync',
				'get_property',
				{ connection_id: connectionId },
			);
			return { connectionId, settings, information };
		}
		if (operation === 'getAll') {
			const options = this.getNodeParameter('options', i, {}) as IDataObject;
			const data = await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'list_conn', {
				is_tray: false,
				group_by: (options.groupBy as string) ?? 'group_by_user',
			});
			return (data.conn as IDataObject[]) ?? [];
		}
		if (operation === 'getLogs') {
			return await getConnectionLogs.call(this, session, i);
		}
		if (operation === 'pause' || operation === 'resume') {
			const allConnections = this.getNodeParameter('allConnections', i, false) as boolean;
			const params: IDataObject = {};
			if (!allConnections) {
				params.connection_id = getPositiveId.call(this, 'connectionId', 'Connection ID', i);
			}
			await synologyApiRequest.call(this, session, 'SYNO.CloudSync', operation, params);
			return allConnections
				? { success: true, all: true }
				: { success: true, connectionId: params.connection_id };
		}
	} else if (resource === 'cloudSyncReport') {
		if (operation === 'getConfig') {
			return await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'get_config');
		}
		if (operation === 'getRecentlyChanged') {
			return await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'get_recently_change');
		}
	} else if (resource === 'cloudSyncTask') {
		const connectionId = getPositiveId.call(this, 'connectionId', 'Connection ID', i);
		if (operation === 'delete') {
			const sessionId = getPositiveId.call(this, 'sessionId', 'Task ID', i);
			await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'unlink_session', {
				connection_id: connectionId,
				session_id: sessionId,
			});
			return { deleted: true, success: true, connectionId, sessionId };
		}
		if (operation === 'getAll') {
			const data = await synologyApiRequest.call(this, session, 'SYNO.CloudSync', 'list_sess', {
				connection_id: connectionId,
			});
			return (data.sess as IDataObject[]) ?? [];
		}
	}
	return undefined;
}
