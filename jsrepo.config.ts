import { defineConfig } from 'jsrepo';

export default defineConfig({
	repos: ['@ieedan/shadcn-svelte-extras'],
	paths: {
		ui: './src/lib/components/ui',
		hook: './src/lib/hooks',
		util: './src/lib/utils',
		lib: './src/lib'
	}
});
