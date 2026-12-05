import eslint from '@eslint/js';
import angular from 'angular-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Every package except the Angular UI, which has its own block below. */
const nodeTsPackages = ['packages/*/**/*.ts'];
const nodeTsIgnores = ['packages/ui/**'];

export default tseslint.config(
	{
		ignores: [
			'**/dist/**',
			'**/node_modules/**',
			'**/.angular/**',
			'**/coverage/**',
			'package-lock.json',
			// Generated output, as in .gitignore: installs, bundles, toolchains, node caches.
			'.local-install/**',
			'.release/**',
			'artifacts/**',
			'vendor/**',
			'ui-dist/**',
			'.tools/**',
			'launcher/target/**',
			'**/.langflower/.cache/**',
		],
	},
	{
		files: ['**/*.{js,mjs,cjs}'],
		extends: [eslint.configs.recommended, prettier],
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: 'module',
			globals: globals.node,
		},
		rules: {
			'no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
				},
			],
		},
	},
	{
		files: nodeTsPackages,
		ignores: nodeTsIgnores,
		extends: [
			eslint.configs.recommended,
			...tseslint.configs.recommendedTypeChecked,
			prettier,
		],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
				},
			],
		},
	},
	{
		// Package tsconfigs exclude tests, so the project service cannot type them.
		files: [
			'packages/*/**/*.test.ts',
			'packages/*/**/*.test-d.ts',
			'packages/*/**/test/samples/**/*.ts',
		],
		ignores: nodeTsIgnores,
		extends: [tseslint.configs.disableTypeChecked],
		languageOptions: {
			parserOptions: { projectService: false, project: null },
		},
	},
	{
		files: ['packages/ui/**/*.ts'],
		extends: [
			eslint.configs.recommended,
			...tseslint.configs.recommendedTypeChecked,
			...angular.configs.tsRecommended,
			prettier,
		],
		processor: angular.processInlineTemplates,
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
				},
			],
		},
	},
	{
		files: ['packages/ui/**/*.html'],
		extends: [
			...angular.configs.templateRecommended,
			...angular.configs.templateAccessibility,
			prettier,
		],
	},
);
