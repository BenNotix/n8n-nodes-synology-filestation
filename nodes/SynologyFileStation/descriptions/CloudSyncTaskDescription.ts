import type { INodeProperties } from 'n8n-workflow';

export const cloudSyncTaskOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['cloudSyncTask'] } },
		options: [
			{
				name: 'Delete',
				value: 'delete',
				description: 'Remove a sync task from its connection (synced files stay on both sides)',
				action: 'Delete a sync task',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'List the sync tasks (folder pairs) of a connection and their status',
				action: 'Get many sync tasks',
			},
		],
		default: 'getAll',
	},
];

export const cloudSyncTaskFields: INodeProperties[] = [
	{
		displayName: 'Connection ID',
		name: 'connectionId',
		type: 'number',
		required: true,
		default: 0,
		description:
			'ID of the cloud connection the tasks belong to. Find it with Cloud Sync Connection → Get Many.',
		displayOptions: { show: { resource: ['cloudSyncTask'], operation: ['delete', 'getAll'] } },
	},
	{
		displayName: 'Task ID',
		name: 'sessionId',
		type: 'number',
		required: true,
		default: 0,
		description: 'ID of the sync task. Find it with Get Many (field "sess_id").',
		displayOptions: { show: { resource: ['cloudSyncTask'], operation: ['delete'] } },
	},
];
