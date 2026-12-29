import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "typesense";
import type { DocumentRecord } from "typesense-fumadocs-adapter";
import { getDefaultCollectionFields, sync } from "typesense-fumadocs-adapter";

const typesenseCollectionName = "better-auth-docs";
// The adapter applies collection settings only to records with a locale.
const searchLocale = "en";

export function getTypesenseSyncSkipReason(env: NodeJS.ProcessEnv) {
	const url = env.NEXT_PUBLIC_TYPESENSE_SERVER_URL;
	const adminKey = env.TYPESENSE_ADMIN_API_KEY;

	if (!url || !adminKey) {
		return "[Typesense] env vars not set, skipping sync.";
	}

	if (!env.VERCEL) {
		return "[Typesense] not running on Vercel, skipping sync.";
	}

	if (!env.VERCEL_ENV) {
		return "[Typesense] Vercel environment is missing, skipping sync.";
	}

	if (env.VERCEL_ENV !== "production") {
		return `[Typesense] Vercel environment is "${env.VERCEL_ENV}", skipping sync.`;
	}

	if (env.VERCEL_GIT_COMMIT_REF !== "main") {
		return `[Typesense] Branch is "${env.VERCEL_GIT_COMMIT_REF}", skipping sync.`;
	}

	return null;
}

async function main() {
	const skipReason = getTypesenseSyncSkipReason(process.env);
	if (skipReason) {
		console.log(skipReason);
		return;
	}

	const url = process.env.NEXT_PUBLIC_TYPESENSE_SERVER_URL;
	const adminKey = process.env.TYPESENSE_ADMIN_API_KEY;
	if (!url || !adminKey) {
		console.warn(
			"[Typesense] env vars not set after skip check, skipping sync.",
		);
		return;
	}

	// Next.js writes prerendered output under a route-scoped cache directory when
	// a deployment adapter is active, so match the route path instead of a fixed one.
	const serverDir = ".next/server";
	const outputs = fs.globSync("**/api/docs/static.json.body", {
		cwd: serverDir,
	});
	if (outputs.length !== 1) {
		throw new Error(
			`Typesense build output was not found exactly once: ${outputs.length} matches.`,
		);
	}
	const filePath = path.join(serverDir, outputs[0]);

	const serverUrl = new URL(url);
	const content = fs.readFileSync(filePath, "utf8");
	const records = JSON.parse(content) as DocumentRecord[];
	if (records.length === 0) {
		throw new Error("Typesense build output contains no records.");
	}

	const client = new Client({
		nodes: [
			{
				host: serverUrl.hostname,
				port:
					Number(serverUrl.port) ||
					(serverUrl.protocol === "https:" ? 443 : 80),
				protocol: serverUrl.protocol.replace(":", ""),
			},
		],
		apiKey: adminKey,
		connectionTimeoutSeconds: 30,
	});

	await sync(client, {
		typesenseCollectionName,
		documents: records.map((record) => ({ ...record, locale: searchLocale })),
		customLocaleCollectionSettings: {
			[searchLocale]: {
				// The adapter does not index section headings by default; searches rank by them.
				field_definitions: [
					...getDefaultCollectionFields(searchLocale).filter(
						(field) => field.name !== "section",
					),
					{
						name: "section",
						type: "string",
						optional: true,
						index: true,
						locale: searchLocale,
					},
				],
			},
		},
	});
	const collection = await client
		.collections(typesenseCollectionName)
		.retrieve();
	if (collection.num_documents === 0) {
		throw new Error("Typesense search index is empty after sync.");
	}

	console.log(`[Typesense] search updated: ${records.length} records`);
}

if (import.meta.main) {
	await main();
}
