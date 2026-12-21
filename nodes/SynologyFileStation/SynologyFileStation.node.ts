import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { archiveFields, archiveOperations } from './descriptions/ArchiveDescription';
import {
	backgroundTaskFields,
	backgroundTaskOperations,
} from './descriptions/BackgroundTaskDescription';
import {
	cloudSyncConnectionFields,
	cloudSyncConnectionOperations,
} from './descriptions/CloudSyncConnectionDescription';
import {
	cloudSyncReportFields,
	cloudSyncReportOperations,
} from './descriptions/CloudSyncReportDescription';
import {
	cloudSyncTaskFields,
	cloudSyncTaskOperations,
} from './descriptions/CloudSyncTaskDescription';
import { CLOUD_SYNC_RESOURCES, executeCloudSync } from './CloudSync';
import { favoriteFields, favoriteOperations } from './descriptions/FavoriteDescription';
import { fileFields, fileOperations } from './descriptions/FileDescription';
import { folderFields, folderOperations } from './descriptions/FolderDescription';
import { searchFields, searchOperations } from './descriptions/SearchDescription';
import { shareFields, shareOperations } from './descriptions/ShareDescription';
import { utilityFields, utilityOperations } from './descriptions/UtilityDescription';
import type { SynologySession } from './GenericFunctions';
import {
	dsmErrorCode,
	errorMessageForCode,
	fileErrorMessage,
	fileNameFromPath,
	fileStationPathHint,
	normalizeFileStationPath,
	resolvedApiVersion,
	runSynologySearch,
	synologyApiRequest,
	synologyBinaryRequest,
	synologyLogin,
	synologyLogout,
	synologyUploadRequest,
	toEpochSeconds,
	waitForSynologyTask,
} from './GenericFunctions';

/** Add a param only when the user actually provided a value. */
function addIfSet(params: IDataObject, key: string, value: unknown): void {
	if (value === undefined || value === null || value === '') {
		return;
	}
	if (Array.isArray(value) && value.length === 0) {
		return;
	}
	params[key] = value;
}

/**
 * DSM error codes that genuinely mean "you may not write here" for the
 * Check Permission operation: permission denials (105, 403-407), a missing
 * path (408), a read-only file system (411) and an existing file (414).
 * Anything else (session timeout, system busy…) is a real failure.
 */
const NOT_WRITABLE_CODES = [105, 403, 404, 405, 406, 407, 408, 411, 414];

/**
 * Map the tri-state "If Target Exists" node option to the API's tri-state
 * `overwrite` parameter (true = overwrite, false = skip, omitted = fail).
 */
function overwriteToBoolean(value: unknown): boolean | undefined {
	if (value === 'overwrite') {
		return true;
	}
	if (value === 'skip') {
		return false;
	}
	return undefined;
}

/**
 * Per-file responses (getinfo, create, rename) report failures as a `code` on
 * the file object instead of a top-level error.
 */
function assertNoFileError(
	this: IExecuteFunctions,
	file: IDataObject,
	itemIndex: number,
): IDataObject {
	if (typeof file.code === 'number') {
		const path = typeof file.path === 'string' ? file.path : undefined;
		throw new NodeOperationError(
			this.getNode(),
			`${fileErrorMessage(file.code)} (error ${file.code})${path !== undefined ? `: ${path}` : ''}`,
			{ itemIndex, description: path !== undefined ? fileStationPathHint(path) : undefined },
		);
	}
	return file;
}

/** Best-effort file extension derived from a response media type. */
function extensionFromMimeType(mimeType?: string): string | undefined {
	const subtype = mimeType?.split(';')[0].trim().split('/')[1];
	if (subtype === undefined) {
		return undefined;
	}
	const extension = (subtype === 'jpeg' ? 'jpg' : subtype).replace(/^x-/, '');
	return /^[a-z0-9]{1,5}$/.test(extension) ? extension : undefined;
}

export class SynologyFileStation implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Synology File Station',
		name: 'synologyFileStation',
		icon: { light: 'file:../../icons/synology.svg', dark: 'file:../../icons/synology.dark.svg' },
		group: ['transform'],
		version: [1, 1.1],
		defaultVersion: 1.1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Manage files on a Synology NAS through the DSM File Station API, and its Cloud Sync connections',
		defaults: {
			name: 'Synology File Station',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		builderHint: {
			searchHint:
				'Manages files on a Synology NAS through the DSM File Station API: upload, download, copy, move, rename, delete, search, share links, archives and checksums. Paths start with a shared folder name, e.g. /photo/report.pdf. Folder > List Shares lists the shared folders. The Cloud Sync resources list, pause, resume and monitor the Cloud Sync connections of the NAS (Google Drive, Dropbox, OneDrive, S3…); they need the Cloud Sync package.',
			relatedNodes: [
				{
					nodeType: 'n8n-nodes-synology-filestation.synologyFileStationTrigger',
					relationHint: 'Starts a workflow when files are created or updated in a NAS folder',
				},
			],
		},
		credentials: [
			{
				name: 'synologyApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Archive',
						value: 'archive',
						description: 'Compress files into ZIP/7z archives, extract or inspect them',
					},
					{
						name: 'Background Task',
						value: 'backgroundTask',
						description:
							'Track the long-running copy/move/delete/compress/extract tasks of the NAS',
					},
					{
						name: 'Cloud Sync Connection',
						value: 'cloudSyncConnection',
						description:
							'Cloud provider connections of the Cloud Sync package: list them with their sync status, pause, resume, read their logs',
					},
					{
						name: 'Cloud Sync Report',
						value: 'cloudSyncReport',
						description: 'Cloud Sync package configuration and recently synchronized files',
					},
					{
						name: 'Cloud Sync Task',
						value: 'cloudSyncTask',
						description: 'Folder pairs synchronized by a Cloud Sync connection',
					},
					{
						name: 'Favorite',
						value: 'favorite',
						description: "Manage the account's favorite folders",
					},
					{
						name: 'File',
						value: 'file',
						description:
							'Upload, download, copy, move, rename or delete files, or check whether they exist',
					},
					{
						name: 'Folder',
						value: 'folder',
						description: 'Create and delete folders, list their contents or the shared folders',
					},
					{
						name: 'Search',
						value: 'search',
						description: 'Find files on the NAS by name, extension, size, dates, owner',
					},
					{
						name: 'Share Link',
						value: 'share',
						description: 'Create and manage public share links for files and folders',
					},
					{
						name: 'Utility',
						value: 'utility',
						description: 'Checksums, folder sizes, thumbnails, permission checks and NAS info',
					},
				],
				default: 'file',
			},
			...archiveOperations,
			...archiveFields,
			...backgroundTaskOperations,
			...backgroundTaskFields,
			...cloudSyncConnectionOperations,
			...cloudSyncConnectionFields,
			...cloudSyncReportOperations,
			...cloudSyncReportFields,
			...cloudSyncTaskOperations,
			...cloudSyncTaskFields,
			...favoriteOperations,
			...favoriteFields,
			...fileOperations,
			...fileFields,
			...folderOperations,
			...folderFields,
			...searchOperations,
			...searchFields,
			...shareOperations,
			...shareFields,
			...utilityOperations,
			...utilityFields,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		// Version 1.1 moved optional fields into Options; version 1 nodes keep
		// reading them from the top level, where their workflows saved them
		const isV1 = this.getNode().typeVersion < 1.1;

		// Read a path parameter with cleanup of the most common paste mistakes
		const getPath = (parameterName: string, itemIndex: number): string =>
			normalizeFileStationPath.call(
				this,
				this.getNodeParameter(parameterName, itemIndex),
				itemIndex,
			);

		// One File Station session for the whole execution
		const session: SynologySession = await synologyLogin.call(this);

		try {
			for (let i = 0; i < items.length; i++) {
				try {
					let responseData: IDataObject | IDataObject[] | undefined;

					if (CLOUD_SYNC_RESOURCES.includes(resource)) {
						responseData = await executeCloudSync.call(this, session, resource, operation, i);
					} else if (resource === 'file') {
						if (operation === 'copy' || operation === 'move') {
							const path = getPath('path', i);
							const destinationFolderPath = getPath('destinationFolderPath', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								path: [path],
								dest_folder_path: destinationFolderPath,
								remove_src: operation === 'move',
							};
							addIfSet(params, 'overwrite', overwriteToBoolean(options.overwrite));
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.CopyMove',
								'start',
								params,
							);
							const taskid = start.taskid as string;
							if (options.waitForCompletion === false) {
								responseData = { taskid };
							} else {
								const status = await waitForSynologyTask.call(
									this,
									session,
									'SYNO.FileStation.CopyMove',
									taskid,
									(options.maxWaitTime as number) ?? 300,
									i,
									params,
								);
								responseData = { success: true, path, destinationFolderPath, ...status };
							}
						} else if (operation === 'delete') {
							const path = getPath('path', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								path: [path],
								recursive: options.recursive !== false,
							};
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Delete',
								'start',
								params,
							);
							const taskid = start.taskid as string;
							if (options.waitForCompletion === false) {
								responseData = { taskid };
							} else {
								const status = await waitForSynologyTask.call(
									this,
									session,
									'SYNO.FileStation.Delete',
									taskid,
									(options.maxWaitTime as number) ?? 300,
									i,
									params,
								);
								responseData = { deleted: true, success: true, path, ...status };
							}
						} else if (operation === 'download') {
							const path = getPath('path', i);
							const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
							const info = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.List',
								'getinfo',
								{ path: [path], additional: ['size', 'time', 'type'] },
							);
							const file = assertNoFileError.call(
								this,
								((info.files as IDataObject[]) ?? [])[0] ?? {},
								i,
							);
							const { content, contentType } = await synologyBinaryRequest.call(
								this,
								session,
								'SYNO.FileStation.Download',
								'download',
								{ path: [path], mode: 'download' },
							);
							// A folder is delivered as a ZIP archive
							const isFolder = file.isdir === true;
							const fileName = isFolder
								? `${(file.name as string) ?? fileNameFromPath(path)}.zip`
								: ((file.name as string) ?? fileNameFromPath(path));
							const binaryData = await this.helpers.prepareBinaryData(
								content,
								fileName,
								isFolder ? 'application/zip' : contentType,
							);
							returnData.push({
								json: file,
								binary: { [binaryPropertyName]: binaryData },
								pairedItem: { item: i },
							});
							continue;
						} else if (operation === 'exists') {
							const path = getPath('path', i);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.List',
								'getinfo',
								{ path: [path] },
							);
							const file = ((data.files as IDataObject[]) ?? [])[0] ?? {};
							if (typeof file.code === 'number') {
								if (file.code === 408) {
									// "No such file or directory" is the answer, not an error
									responseData = { exists: false, path };
								} else {
									assertNoFileError.call(this, file, i);
								}
							} else {
								responseData = { exists: true, path, isdir: file.isdir === true };
							}
						} else if (operation === 'get') {
							const path = getPath('path', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = { path: [path] };
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.List',
								'getinfo',
								params,
							);
							responseData = assertNoFileError.call(
								this,
								((data.files as IDataObject[]) ?? [])[0] ?? {},
								i,
							);
						} else if (operation === 'rename') {
							const path = getPath('path', i);
							const newName = this.getNodeParameter('newName', i) as string;
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Rename',
								'rename',
								{ path: [path], name: [newName] },
							);
							responseData = assertNoFileError.call(
								this,
								((data.files as IDataObject[]) ?? [])[0] ?? {},
								i,
							);
						} else if (operation === 'upload') {
							const folderPath = getPath('folderPath', i);
							const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
							const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
							const fileName = isV1
								? (this.getNodeParameter('fileName', i, '') as string)
								: (options.fileName as string);
							const name = fileName || binaryData.fileName || 'unnamed';
							const params: IDataObject = {
								path: folderPath,
								create_parents: options.createParents !== false,
							};
							// The overwrite parameter changed type in version 3 of the Upload API
							const overwrite = overwriteToBoolean(options.overwrite);
							if (overwrite !== undefined) {
								params.overwrite =
									resolvedApiVersion(session, 'SYNO.FileStation.Upload') >= 3
										? (options.overwrite as string)
										: overwrite;
							}
							const data = await synologyUploadRequest.call(this, session, params, {
								name,
								content: buffer,
								mimeType: binaryData.mimeType ?? 'application/octet-stream',
							});
							responseData = {
								success: true,
								name,
								path: `${folderPath.replace(/\/+$/, '')}/${name}`,
								size: buffer.length,
								...data,
							};
						}
					} else if (resource === 'folder') {
						if (operation === 'create') {
							const folderPath = getPath('folderPath', i);
							const name = this.getNodeParameter('name', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								folder_path: [folderPath],
								name: [name],
								force_parent: options.forceParent !== false,
							};
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.CreateFolder',
								'create',
								params,
							);
							responseData = assertNoFileError.call(
								this,
								((data.folders as IDataObject[]) ?? [])[0] ?? {},
								i,
							);
						} else if (operation === 'delete') {
							const path = getPath('path', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								path: [path],
								recursive: options.recursive !== false,
							};
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Delete',
								'start',
								params,
							);
							const taskid = start.taskid as string;
							if (options.waitForCompletion === false) {
								responseData = { taskid };
							} else {
								const status = await waitForSynologyTask.call(
									this,
									session,
									'SYNO.FileStation.Delete',
									taskid,
									(options.maxWaitTime as number) ?? 300,
									i,
									params,
								);
								responseData = { deleted: true, success: true, path, ...status };
							}
						} else if (operation === 'getAll') {
							const folderPath = getPath('folderPath', i);
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								folder_path: folderPath,
								// limit 0 lists everything
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'filetype', options.fileType);
							addIfSet(params, 'pattern', options.pattern);
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.List',
								'list',
								params,
							);
							responseData = (data.files as IDataObject[]) ?? [];
						} else if (operation === 'listShares') {
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'onlywritable', options.onlyWritable);
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.List',
								'list_share',
								params,
							);
							responseData = (data.shares as IDataObject[]) ?? [];
						} else if (operation === 'listMountPoints') {
							const type = this.getNodeParameter('mountType', i) as string;
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								type,
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.VirtualFolder',
								'list',
								params,
							);
							responseData = (data.folders as IDataObject[]) ?? [];
						}
					} else if (resource === 'share') {
						if (operation === 'clearInvalid') {
							await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'clear_invalid',
							);
							responseData = { success: true };
						} else if (operation === 'create') {
							const path = getPath('path', i);
							const additionalFields = this.getNodeParameter(
								'additionalFields',
								i,
								{},
							) as IDataObject;
							const params: IDataObject = { path };
							addIfSet(params, 'password', additionalFields.password);
							addIfSet(params, 'date_expired', additionalFields.dateExpired);
							addIfSet(params, 'date_available', additionalFields.dateAvailable);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'create',
								params,
							);
							const link = ((data.links as IDataObject[]) ?? [])[0] ?? {};
							if (typeof link.error === 'number' && link.error !== 0) {
								throw new NodeOperationError(
									this.getNode(),
									`Failed to create the share link: ${errorMessageForCode('SYNO.FileStation.Sharing', link.error)} (error ${link.error})`,
									{ itemIndex: i, description: fileStationPathHint(path) },
								);
							}
							responseData = link;
						} else if (operation === 'delete') {
							const id = this.getNodeParameter('id', i) as string;
							await synologyApiRequest.call(this, session, 'SYNO.FileStation.Sharing', 'delete', {
								id,
							});
							responseData = { deleted: true, success: true, id };
						} else if (operation === 'get') {
							const id = this.getNodeParameter('id', i) as string;
							responseData = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'getinfo',
								{ id },
							);
						} else if (operation === 'getAll') {
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'force_clean', options.forceClean);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'list',
								params,
							);
							responseData = (data.links as IDataObject[]) ?? [];
						} else if (operation === 'update') {
							const id = this.getNodeParameter('id', i) as string;
							const updateFields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
							const params: IDataObject = { id };
							if (updateFields.removePassword === true) {
								if (typeof updateFields.password === 'string' && updateFields.password !== '') {
									throw new NodeOperationError(
										this.getNode(),
										'Set either Password or Remove Password, not both',
										{ itemIndex: i },
									);
								}
								// An empty password removes the protection
								params.password = '';
							} else {
								addIfSet(params, 'password', updateFields.password);
							}
							addIfSet(params, 'date_expired', updateFields.dateExpired);
							addIfSet(params, 'date_available', updateFields.dateAvailable);
							if (Object.keys(params).length === 1) {
								throw new NodeOperationError(
									this.getNode(),
									'Please add at least one field to update',
									{ itemIndex: i },
								);
							}
							await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'edit',
								params,
							);
							responseData = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Sharing',
								'getinfo',
								{ id },
							);
						}
					} else if (resource === 'search') {
						if (operation === 'find') {
							const folderPath = getPath('folderPath', i);
							const pattern = this.getNodeParameter('pattern', i, '') as string;
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;

							const startParams: IDataObject = { folder_path: [folderPath] };
							addIfSet(startParams, 'pattern', pattern);
							addIfSet(startParams, 'extension', filters.extension);
							addIfSet(startParams, 'filetype', filters.fileType);
							addIfSet(startParams, 'owner', filters.owner);
							addIfSet(startParams, 'group', filters.group);
							if (filters.recursive === false) {
								startParams.recursive = false;
							}
							if (typeof filters.sizeFrom === 'number' && filters.sizeFrom > 0) {
								startParams.size_from = filters.sizeFrom;
							}
							if (typeof filters.sizeTo === 'number' && filters.sizeTo > 0) {
								startParams.size_to = filters.sizeTo;
							}
							for (const [filterKey, paramKey] of [
								['mtimeFrom', 'mtime_from'],
								['mtimeTo', 'mtime_to'],
								['crtimeFrom', 'crtime_from'],
								['crtimeTo', 'crtime_to'],
								['atimeFrom', 'atime_from'],
								['atimeTo', 'atime_to'],
							] as Array<[string, string]>) {
								const value = filters[filterKey] as string | undefined;
								if (value !== undefined && value !== '') {
									startParams[paramKey] = toEpochSeconds.call(this, value, i);
								}
							}

							const listParams: IDataObject = {
								// -1 lists all matches; 0 would list nothing
								limit: returnAll ? -1 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(listParams, 'sort_by', options.sortBy);
							addIfSet(listParams, 'sort_direction', options.sortDirection);
							addIfSet(listParams, 'additional', options.additional);
							responseData = await runSynologySearch.call(
								this,
								session,
								startParams,
								listParams,
								(options.maxWaitTime as number) ?? 60,
							);
						}
					} else if (resource === 'archive') {
						if (operation === 'compress') {
							const path = getPath('path', i);
							const destinationFilePath = getPath('destinationFilePath', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								path: [path],
								dest_file_path: destinationFilePath,
							};
							addIfSet(params, 'level', options.level);
							addIfSet(params, 'mode', options.mode);
							addIfSet(params, 'format', options.format);
							addIfSet(params, 'password', options.password);
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Compress',
								'start',
								params,
							);
							const taskid = start.taskid as string;
							if (options.waitForCompletion === false) {
								responseData = { taskid };
							} else {
								const status = await waitForSynologyTask.call(
									this,
									session,
									'SYNO.FileStation.Compress',
									taskid,
									(options.maxWaitTime as number) ?? 300,
									i,
									params,
								);
								responseData = { success: true, path, destinationFilePath, ...status };
							}
						} else if (operation === 'extract') {
							const filePath = getPath('filePath', i);
							const destinationFolderPath = getPath('destinationFolderPath', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								file_path: filePath,
								dest_folder_path: destinationFolderPath,
								overwrite: options.overwrite === true,
								keep_dir: options.keepDir !== false,
								create_subfolder: options.createSubfolder === true,
							};
							addIfSet(params, 'password', options.password);
							addIfSet(params, 'codepage', options.codepage);
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Extract',
								'start',
								params,
							);
							const taskid = start.taskid as string;
							if (options.waitForCompletion === false) {
								responseData = { taskid };
							} else {
								const status = await waitForSynologyTask.call(
									this,
									session,
									'SYNO.FileStation.Extract',
									taskid,
									(options.maxWaitTime as number) ?? 300,
									i,
									params,
								);
								responseData = { success: true, filePath, destinationFolderPath, ...status };
							}
						} else if (operation === 'listContents') {
							const filePath = getPath('filePath', i);
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								file_path: filePath,
								// -1 lists all archived files
								limit: returnAll ? -1 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'password', options.password);
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'codepage', options.codepage);
							// The archive root is listed when no folder item ID is set (-1)
							if (typeof options.folderItemId === 'number' && options.folderItemId >= 0) {
								params.item_id = options.folderItemId;
							}
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Extract',
								'list',
								params,
							);
							responseData = (data.items as IDataObject[]) ?? [];
						}
					} else if (resource === 'utility') {
						if (operation === 'checkPermission') {
							const path = getPath('path', i);
							const fileName = this.getNodeParameter('fileName', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								path,
								filename: fileName,
								create_only: options.createOnly !== false,
							};
							addIfSet(params, 'overwrite', overwriteToBoolean(options.overwrite));
							try {
								await synologyApiRequest.call(
									this,
									session,
									'SYNO.FileStation.CheckPermission',
									'write',
									params,
								);
								responseData = { writable: true, path, filename: fileName };
							} catch (error) {
								// The API reports "not writable" as an error response, but only
								// genuine permission/path errors mean "not writable". Session or
								// system errors must fail the execution instead of producing a
								// false negative
								const code = dsmErrorCode(error);
								if (code !== undefined && NOT_WRITABLE_CODES.includes(code)) {
									responseData = {
										writable: false,
										path,
										filename: fileName,
										reason: (error as Error).message,
									};
								} else {
									const notAPermissionError = error;
									throw notAPermissionError;
								}
							}
						} else if (operation === 'dirSize') {
							const path = getPath('path', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.DirSize',
								'start',
								{ path: [path] },
							);
							const status = await waitForSynologyTask.call(
								this,
								session,
								'SYNO.FileStation.DirSize',
								start.taskid as string,
								(options.maxWaitTime as number) ?? 300,
								i,
								{ path: [path] },
							);
							responseData = { path, ...status };
						} else if (operation === 'getInfo') {
							responseData = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Info',
								'get',
							);
						} else if (operation === 'md5') {
							const path = getPath('path', i);
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const start = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.MD5',
								'start',
								{ file_path: path },
							);
							const status = await waitForSynologyTask.call(
								this,
								session,
								'SYNO.FileStation.MD5',
								start.taskid as string,
								(options.maxWaitTime as number) ?? 300,
								i,
								{ file_path: path },
							);
							responseData = { path, md5: status.md5 };
						} else if (operation === 'thumbnail') {
							const path = getPath('path', i);
							const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = { path };
							addIfSet(params, 'size', options.size);
							addIfSet(params, 'rotate', options.rotate);
							const { content, contentType } = await synologyBinaryRequest.call(
								this,
								session,
								'SYNO.FileStation.Thumb',
								'get',
								params,
							);
							const sourceName = fileNameFromPath(path);
							const dotIndex = sourceName.lastIndexOf('.');
							const stem = dotIndex > 0 ? sourceName.slice(0, dotIndex) : sourceName;
							const extension = extensionFromMimeType(contentType) ?? 'jpg';
							const binaryData = await this.helpers.prepareBinaryData(
								content,
								`${stem}_thumbnail.${extension}`,
								contentType,
							);
							returnData.push({
								json: { path, size: (options.size as string) ?? 'small' },
								binary: { [binaryPropertyName]: binaryData },
								pairedItem: { item: i },
							});
							continue;
						}
					} else if (resource === 'favorite') {
						if (operation === 'add') {
							const path = getPath('path', i);
							const name = this.getNodeParameter('name', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = { path, name };
							addIfSet(params, 'index', options.index);
							await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Favorite',
								'add',
								params,
							);
							responseData = { success: true, path, name };
						} else if (operation === 'clearBroken') {
							await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Favorite',
								'clear_broken',
							);
							responseData = { success: true };
						} else if (operation === 'delete') {
							const path = getPath('path', i);
							await synologyApiRequest.call(this, session, 'SYNO.FileStation.Favorite', 'delete', {
								path,
							});
							responseData = { deleted: true, success: true, path };
						} else if (operation === 'getAll') {
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'status_filter', options.statusFilter);
							addIfSet(params, 'additional', options.additional);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.Favorite',
								'list',
								params,
							);
							responseData = (data.favorites as IDataObject[]) ?? [];
						} else if (operation === 'update') {
							const path = getPath('path', i);
							const name = this.getNodeParameter('name', i) as string;
							await synologyApiRequest.call(this, session, 'SYNO.FileStation.Favorite', 'edit', {
								path,
								name,
							});
							responseData = { success: true, path, name };
						}
					} else if (resource === 'backgroundTask') {
						if (operation === 'clearFinished') {
							const taskIds = isV1
								? (this.getNodeParameter('taskIds', i, '') as string)
								: (((this.getNodeParameter('options', i, {}) as IDataObject).taskIds as string) ??
									'');
							const params: IDataObject = {};
							const ids = taskIds
								.split(',')
								.map((id) => id.trim())
								.filter((id) => id.length > 0);
							if (ids.length > 0) {
								params.taskid = ids;
							}
							await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.BackgroundTask',
								'clear_finished',
								params,
							);
							responseData = { success: true };
						} else if (operation === 'getAll') {
							const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const params: IDataObject = {
								limit: returnAll ? 0 : (this.getNodeParameter('limit', i, 50) as number),
							};
							addIfSet(params, 'sort_by', options.sortBy);
							addIfSet(params, 'sort_direction', options.sortDirection);
							addIfSet(params, 'api_filter', options.apiFilter);
							const data = await synologyApiRequest.call(
								this,
								session,
								'SYNO.FileStation.BackgroundTask',
								'list',
								params,
							);
							responseData = (data.tasks as IDataObject[]) ?? [];
						}
					}

					if (responseData === undefined) {
						throw new NodeOperationError(
							this.getNode(),
							`The operation "${operation}" is not supported for resource "${resource}"`,
							{ itemIndex: i },
						);
					}

					const executionData = this.helpers.constructExecutionMetaData(
						this.helpers.returnJsonArray(responseData),
						{ itemData: { item: i } },
					);
					returnData.push(...executionData);
				} catch (error) {
					if (this.continueOnFail()) {
						returnData.push({
							json: { error: (error as Error).message },
							pairedItem: { item: i },
						});
						continue;
					}
					if (error instanceof NodeApiError || error instanceof NodeOperationError) {
						const alreadyWrapped = error;
						throw alreadyWrapped;
					}
					throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
				}
			}
		} finally {
			await synologyLogout.call(this, session);
		}

		return [returnData];
	}
}
