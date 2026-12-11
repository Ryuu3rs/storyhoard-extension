import globals from "globals"
import svelte from "eslint-plugin-svelte"
import tseslint from "typescript-eslint"

// Globals injected by WXT auto-imports and the WebExtension runtime.
const wxtGlobals = {
    browser: "readonly",
    chrome: "readonly",
    defineBackground: "readonly",
    defineContentScript: "readonly",
    defineUnlistedScript: "readonly"
}

const CORE_IMPORT_MESSAGE = "src/core must not import feature or background code; move the shared piece into src/core."
// updateManga was a generic partial patch to a title. Every title write is now an intent function in
// src/core/repositories/titles.ts that keeps its field groups whole (ECO_EXTENSION_ARCHITECTURE.md 5.4).
const NO_GENERIC_TITLE_PATCH = [
    "FunctionDeclaration[id.name='updateManga']",
    "VariableDeclarator[id.name='updateManga']",
    "ImportSpecifier[imported.name='updateManga']",
    "ImportSpecifier[imported.value='updateManga']",
    "ExportSpecifier[exported.name='updateManga']",
    "ExportSpecifier[exported.value='updateManga']",
    "Property[key.name='updateManga']",
    "Property[key.value='updateManga']",
    "MethodDefinition[key.name='updateManga']",
    "MemberExpression[property.name='updateManga']",
    "MemberExpression[computed=true][property.value='updateManga']",
    "MemberExpression[computed=true][property.quasis.0.value.cooked='updateManga']",
    "CallExpression[callee.name='updateManga']"
].map(selector => ({
    selector,
    message: "updateManga is gone: write a title through an intent function in src/core/repositories/titles.ts"
}))
const FEATURE_IMPORT_MESSAGE =
    'Another feature is reached only through its index: import from "../<feature>", never its files or handlers (ECO_EXTENSION_ARCHITECTURE.md 5.4).'
const PAGE_IMPORT_MESSAGE =
    "Pages reach the database, background and handlers through runtime messages, not imports (ECO_EXTENSION_ARCHITECTURE.md 5.4)."

export default tseslint.config(
    {
        ignores: [
            "**/.output/**",
            "**/.wxt/**",
            "**/node_modules/**",
            "**/dist/**",
            "archive/**",
            ".claude/**",
            ".site-lab/**",
            "tooling/browser-tests/runner/**"
        ]
    },
    ...tseslint.configs.recommended,
    {
        files: ["**/*.{ts,mts,js,mjs}"],
        languageOptions: {
            globals: { ...globals.browser, ...globals.node, ...wxtGlobals }
        },
        rules: {
            "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-non-null-assertion": "off",
            "no-empty": ["error", { allowEmptyCatch: true }]
        }
    },
    ...svelte.configs["flat/recommended"],
    {
        files: ["**/*.svelte", "**/*.svelte.ts"],
        languageOptions: {
            parserOptions: { parser: tseslint.parser },
            globals: { ...globals.browser, ...wxtGlobals }
        },
        rules: {
            "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
            "@typescript-eslint/no-explicit-any": "off",
            // Opinionated style/perf rules - not correctness. Revisit later:
            // each-key would mean keying ~18 list blocks; the SvelteSet/SvelteMap
            // rule conflicts with our reassign-to-trigger-reactivity pattern.
            "svelte/require-each-key": "off",
            "svelte/prefer-svelte-reactivity": "off"
        }
    },
    {
        // Closes the "sortKey 0" bug class permanently: a sortKey must never fall
        // back to a literal 0 (0 sorts before Chapter 1 AND clobbers reading
        // progress). It must come from parseChapterNumber / assignListSortKeys /
        // UNNUMBERED_SORT_KEY instead. See packages/source-sdk/src/chapter-numbering.ts.
        files: ["packages/sources/src/**/*.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        "Property[key.name='sortKey'] > LogicalExpression:matches([operator='||'], [operator='??']) > Literal[value=0]",
                    message:
                        "sortKey must come from parseChapterNumber/assignListSortKeys/UNNUMBERED_SORT_KEY, never a 0 fallback"
                }
            ]
        }
    },
    {
        // Closes the "falsy-0 merge" bug class: `Math.max(a ?? 0, b ?? 0) || undefined`
        // maps two genuine chapter-0 values (Math.max(0,0) === 0, then `0 || undefined`)
        // to undefined, silently wiping real chapter-0 reading progress on
        // relink/merge/import. Merge chapter NUMBERS with maxDefined() instead.
        files: ["apps/extension/src/**/*.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        "LogicalExpression[operator='||'] > CallExpression.left[callee.object.name='Math'][callee.property.name='max']",
                    message: "Math.max(...) || undefined wipes a genuine chapter 0; use maxDefined"
                },
                ...NO_GENERIC_TITLE_PATCH
            ]
        }
    },
    {
        // Handlers must never write Dexie directly - every mutation goes through a
        // named function in src/core/repositories (multi-step writes get a db.transaction there,
        // single writes get a thin wrapper). This keeps every write in one place where
        // its transaction scope and MV3-restart atomicity can be reasoned about, and
        // stops the untransacted multi-step-write bug class from creeping back in.
        // (The Math.max guard is repeated here because a file's `no-restricted-syntax`
        // config does not merge across blocks - the later, more-specific block wins.)
        files: ["apps/extension/src/features/**/*handlers.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        "LogicalExpression[operator='||'] > CallExpression.left[callee.object.name='Math'][callee.property.name='max']",
                    message: "Math.max(...) || undefined wipes a genuine chapter 0; use maxDefined"
                },
                {
                    selector:
                        "CallExpression[callee.object.object.name='db'][callee.property.name=/^(put|bulkPut|add|bulkAdd|update|delete|bulkDelete|modify|clear)$/]",
                    message:
                        "Handlers must not write Dexie directly; move the write into a named function in src/core/repositories"
                },
                {
                    // db.table("manga").update(...), and a write to a collection of a table
                    // (db.table("manga").where(...).modify(...), db.manga.where(...).delete()).
                    selector:
                        "CallExpression[callee.property.name=/^(put|bulkPut|add|bulkAdd|update|delete|bulkDelete|modify|clear)$/] > MemberExpression.callee :matches(CallExpression[callee.object.name='db'][callee.property.name='table'], CallExpression > MemberExpression.callee[object.object.name='db'])",
                    message:
                        "Handlers must not write Dexie directly; move the write into a named function in src/core/repositories"
                },
                ...NO_GENERIC_TITLE_PATCH
            ]
        }
    },
    {
        // Pages and their components have no other no-restricted-syntax block, so the updateManga guard is
        // given to them here (src/**/*.svelte.ts is already under the src block above).
        files: ["apps/extension/entrypoints/**/*.{ts,mts,js,mjs,svelte}", "apps/extension/src/**/*.svelte"],
        rules: {
            "no-restricted-syntax": ["error", ...NO_GENERIC_TITLE_PATCH]
        }
    },
    {
        // The extension's core (src/core) sits under every feature: features may import it, it
        // never imports them. Keeping that one-way is what lets the core own data and its rules.
        // See ECO_EXTENSION_ARCHITECTURE.md, section 5.4.
        files: ["apps/extension/src/core/*.ts"],
        rules: {
            "no-restricted-imports": ["error", { patterns: [{ regex: "^\\.\\./", message: CORE_IMPORT_MESSAGE }] }]
        }
    },
    {
        files: ["apps/extension/src/core/*/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                { patterns: [{ regex: "^\\.\\./\\.\\./", message: CORE_IMPORT_MESSAGE }] }
            ]
        }
    },
    {
        // The repositories still use sync-merge's stamp rules from the account-sync feature; nothing else
        // outside the core is open to them.
        files: ["apps/extension/src/core/repositories/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            regex: "^\\.\\./\\.\\./(?!features/account-sync/sync-merge$)",
                            message: CORE_IMPORT_MESSAGE
                        }
                    ]
                }
            ]
        }
    },
    {
        // A feature shows other features only its index.ts. Tests may still reach into another feature to seed
        // or mock it; vi.mock has to name the file a module really lives in anyway.
        files: ["apps/extension/src/features/**/*.ts"],
        ignores: ["**/*.test.ts", "**/*.fixture.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        { regex: "^\\.\\./(?!\\.\\./)[^/]+/|^(\\.\\./)+features/", message: FEATURE_IMPORT_MESSAGE }
                    ]
                }
            ]
        }
    },
    {
        // Pages sit above the background: they never import the database, background or handler code. Saved
        // covers are the one read they make themselves, through src/core/views/covers.
        files: [
            "apps/extension/entrypoints/app/**/*.{ts,svelte}",
            "apps/extension/entrypoints/popup/**/*.{ts,svelte}",
            "apps/extension/entrypoints/reader/**/*.{ts,svelte}"
        ],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            regex: "(^|/)src/(background|core/db|core/repositories)(/|$)|(^|/)src/features/[^/]+/[^/]*handlers$",
                            message: PAGE_IMPORT_MESSAGE
                        }
                    ]
                }
            ]
        }
    },
    {
        // patchSyncedManga writes a title as given, with no field groups kept whole: only account sync's own
        // stamps go through it. The typescript-eslint rule is used so it stacks with the core
        // no-restricted-imports blocks above instead of replacing them.
        files: ["apps/extension/src/**/*.{ts,svelte}", "apps/extension/entrypoints/**/*.{ts,svelte}"],
        ignores: ["apps/extension/src/core/**", "apps/extension/src/features/account-sync/**", "**/*.test.ts"],
        rules: {
            "@typescript-eslint/no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            regex: "(^|/)core/repositories/shadows$",
                            importNames: ["patchSyncedManga"],
                            message:
                                "patchSyncedManga is account sync's own write; write a title through an intent function in src/core/repositories/titles.ts"
                        }
                    ]
                }
            ]
        }
    }
)
