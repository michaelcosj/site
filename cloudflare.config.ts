import { defineConfig } from '@cloudflare/config/public';

export default defineConfig({
	worker: {
		name: 'michaelcosj-website',
		compatibilityDate: '2026-12-17',
		domains: ['michaelosajeh.com']
	}
});
