import type { LLMsOptions } from "fumadocs-core/mdx-plugins/remark-llms";
import { pageSchema } from "fumadocs-core/source/schema";
import {
	defineCollections,
	defineConfig,
	defineDocs,
} from "fumadocs-mdx/config";
import lastModified from "fumadocs-mdx/plugins/last-modified";
import {
	createFileSystemGeneratorCache,
	createGenerator,
	remarkAutoTypeTable,
} from "fumadocs-typescript";
import convert from "npm-to-yarn";
import * as z from "zod";
import packageMetadata from "../packages/better-auth/package.json" with {
	type: "json",
};
import { docsVersionSources } from "./lib/docs-version-sources";
import type { DocsVersion } from "./lib/docs-versions";
import { docsVersions } from "./lib/docs-versions";

const docsPageSchema = pageSchema.extend({
	sidebarBadge: z.string().min(1).optional(),
	sidebarTitle: z.string().min(1).optional(),
});

const processedMarkdownOptions = {
	mdxAsPlaceholder: ["APIMethod"],
} satisfies LLMsOptions;

function getContentDirectory(version: DocsVersion) {
	return packageMetadata.version.startsWith(`${version.releaseLine}.`)
		? "./content/docs"
		: `./content/${docsVersionSources[version.id].contentDirectory}`;
}

const [betaVersion, latestVersion, version16] = docsVersions;

export const docs = defineDocs({
	dir: getContentDirectory(latestVersion),
	docs: {
		schema: docsPageSchema,
		postprocess: {
			includeProcessedMarkdown: processedMarkdownOptions,
		},
		async: true,
	},
});

export const docsV16 = defineDocs({
	dir: getContentDirectory(version16),
	docs: {
		schema: docsPageSchema,
		postprocess: {
			includeProcessedMarkdown: processedMarkdownOptions,
		},
		async: true,
	},
});

export const docsBeta = defineDocs({
	dir: getContentDirectory(betaVersion),
	docs: {
		schema: docsPageSchema,
		postprocess: {
			includeProcessedMarkdown: processedMarkdownOptions,
		},
		async: true,
	},
});

export const blogCollection = defineCollections({
	type: "doc",
	dir: "./content/blogs",
	schema: z.object({
		title: z.string(),
		description: z.string(),
		date: z.coerce.date(),
		draft: z.boolean().optional(),
		author: z
			.object({
				name: z.string(),
				avatar: z.string(),
				twitter: z.string().optional(),
			})
			.optional(),
		image: z
			.union([
				z.string(),
				z.object({
					light: z.string(),
					dark: z.string(),
				}),
			])
			.optional(),
		tags: z.array(z.string()).optional(),
	}),
	postprocess: {
		includeProcessedMarkdown: true,
	},
});

// Same as Fumadocs' default package managers, plus vlt.
function convertLines(cmd: string, to: "pnpm" | "yarn" | "bun") {
	return cmd
		.split("\n")
		.map((line) => convert(line, to))
		.join("\n");
}

// npm-to-yarn has no vlt target. `vlx` and `vlt create` read flags before
// `--` as their own, so `--` goes before the package's first flag.
function toVlt(line: string) {
	const command = line
		.replace(/^npx /, "vlx ")
		.replace(/^npm (?:install|i)(?=\s|$)/, "vlt install")
		.replace(/^npm (?:uninstall|remove|rm)(?=\s|$)/, "vlt uninstall")
		.replace(/^npm (?:init|create) /, "vlt create ");
	if (!/^(?:vlx|vlt create) /.test(command)) return command;
	const words = command.split(" ");
	const end = words.findIndex((w) => w.startsWith("#") || w.includes("$("));
	const flag = words.findIndex(
		(w, i) => w.startsWith("-") && (end === -1 || i < end),
	);
	if (flag === -1 || words.includes("--")) return command;
	words.splice(flag, 0, "--");
	return words.join(" ");
}

const generator = createGenerator({
	cache: createFileSystemGeneratorCache(".next/fumadocs-typescript"),
});

export default defineConfig({
	mdxOptions: {
		remarkNpmOptions: {
			persist: {
				id: "persist-install",
			},
			packageManagers: [
				{ name: "npm", command: (cmd) => cmd },
				{ name: "pnpm", command: (cmd) => convertLines(cmd, "pnpm") },
				{ name: "yarn", command: (cmd) => convertLines(cmd, "yarn") },
				{ name: "bun", command: (cmd) => convertLines(cmd, "bun") },
				{
					name: "vlt",
					command: (cmd) => cmd.split("\n").map(toVlt).join("\n"),
				},
			],
		},
		remarkPlugins: [[remarkAutoTypeTable, { generator }]],
	},
	plugins: [lastModified()],
});
