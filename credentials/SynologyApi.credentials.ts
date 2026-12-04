import type { ICredentialTestRequest, ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class SynologyApi implements ICredentialType {
	name = 'synologyApi';

	displayName = 'Synology API';

	documentationUrl =
		'https://github.com/BenNotix/n8n-nodes-synology-filestation?tab=readme-ov-file#credentials';

	icon: Icon = { light: 'file:../icons/synology.svg', dark: 'file:../icons/synology.dark.svg' };

	properties: INodeProperties[] = [
		{
			displayName:
				'Use a dedicated DSM account with access limited to the shared folders you need. Accounts protected by 2-factor authentication are not supported: the DSM Web API needs a plain account + password login.',
			name: 'notice',
			type: 'notice',
			default: '',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'e.g. https://nas.example.com:5001',
			description:
				'Address of your Synology DSM, including protocol and port (by default 5000 for HTTP, 5001 for HTTPS). QuickConnect URLs are not supported. Use a direct address or a DDNS hostname.',
		},
		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			required: true,
			default: '',
			description: 'DSM account used to log in',
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
		},
		{
			displayName: 'Ignore SSL Issues (Insecure)',
			name: 'ignoreSslIssues',
			type: 'boolean',
			default: false,
			description:
				'Whether to connect even if SSL certificate validation fails, which is common when DSM uses its default self-signed certificate',
		},
		{
			displayName: 'Custom Headers',
			name: 'customHeaders',
			type: 'fixedCollection',
			typeOptions: { multipleValues: true },
			default: {},
			placeholder: 'Add Header',
			description:
				'Extra HTTP headers sent with every request to the NAS, e.g. the CF-Access-Client-Id and CF-Access-Client-Secret service-token headers when DSM is exposed through a Cloudflare Tunnel protected by Cloudflare Access',
			options: [
				{
					displayName: 'Header',
					name: 'header',
					values: [
						{
							displayName: 'Name',
							name: 'name',
							type: 'string',
							default: '',
							placeholder: 'e.g. CF-Access-Client-Id',
						},
						{
							displayName: 'Value',
							name: 'value',
							type: 'string',
							typeOptions: { password: true },
							default: '',
						},
					],
				},
			],
		},
	];

	// A real DSM login: the NAS answers HTTP 200 with success:false on bad
	// credentials, which the rule below turns into a failed test. The headers
	// expression rebuilds the Custom Headers map so the test also works behind
	// an auth proxy such as Cloudflare Access.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/webapi/auth.cgi',
			qs: {
				api: 'SYNO.API.Auth',
				version: 3,
				method: 'login',
				account: '={{$credentials.username}}',
				passwd: '={{$credentials.password}}',
				session: 'FileStation',
				format: 'sid',
			},
			headers:
				'={{ Object.fromEntries((($credentials.customHeaders || {}).header || []).filter((h) => h.name).map((h) => [h.name, h.value])) }}' as unknown as Record<
					string,
					string
				>,
			skipSslCertificateValidation: '={{$credentials.ignoreSslIssues}}',
		},
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'success',
					value: false,
					message:
						'Login failed. Check the base URL, username and password, and make sure the account is enabled and has no 2-factor authentication',
				},
			},
		],
	};
}
