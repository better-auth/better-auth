import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const workflow = z
	.looseObject({
		jobs: z.looseObject({
			"dist-tag": z.looseObject({
				steps: z.array(
					z.looseObject({
						name: z.string().optional(),
						run: z.string().optional(),
					}),
				),
			}),
		}),
	})
	.parse(
		parse(
			readFileSync(
				resolve(
					import.meta.dirname,
					"../../../.github/workflows/npm-dist-tag.yml",
				),
				"utf8",
			),
		),
	);

function script(name: string) {
	const step = workflow.jobs["dist-tag"].steps.find(
		(candidate) => candidate.name === name,
	);
	if (!step?.run) {
		throw new Error(`No step "${name}"`);
	}
	return step.run;
}

const fakeBin = mkdtempSync(join(tmpdir(), "npm-dist-tag-bin-"));
writeFileSync(
	join(fakeBin, "npm"),
	`#!/usr/bin/env bash
echo "$*" >> "$FIXTURES/npm.log"
[[ -n "\${NPM_FAIL:-}" && "$4" == "$NPM_FAIL@"* ]] && exit 1
exit 0
`,
	{ mode: 0o755 },
);
writeFileSync(
	join(fakeBin, "gh"),
	`#!/usr/bin/env bash
path="\${*: -1}"
case "$path" in
  */environments/npm-dist-tag) file="$FIXTURES/environment.json" ;;
  *"/contents/.changeset/config.json?ref=refs/tags/"*) file="$FIXTURES/\${path##*refs/tags/}.json" ;;
esac
cat "$file" 2> /dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
`,
	{ mode: 0o755 },
);
afterAll(() => {
	rmSync(fakeBin, {
		recursive: true,
		force: true,
	});
});

const fixedGroup = ["fixture-core", "@fixture/plugin"];

function run(
	name: string,
	env: Record<string, string>,
	fixtures: Record<string, object>,
) {
	const directory = mkdtempSync(join(tmpdir(), "npm-dist-tag-"));
	for (const [file, content] of Object.entries(fixtures)) {
		writeFileSync(join(directory, `${file}.json`), JSON.stringify(content));
	}
	writeFileSync(join(directory, "npm.log"), "");
	// GitHub runs `run:` with `bash -e` when no shell is set.
	const result = spawnSync("bash", ["-e", "-c", script(name)], {
		encoding: "utf8",
		env: {
			PATH: `${fakeBin}:${process.env.PATH}`,
			FIXTURES: directory,
			GITHUB_REPOSITORY: "better-auth/better-auth",
			...env,
		},
	});
	const npmCalls = readFileSync(join(directory, "npm.log"), "utf8")
		.split("\n")
		.filter(Boolean);
	rmSync(directory, {
		recursive: true,
		force: true,
	});
	return {
		status: result.status,
		log: `${result.stdout}${result.stderr}`,
		npmCalls,
	};
}

const checkEnvironment = (environment?: object) =>
	run("Check environment", {}, environment ? { environment } : {});

const addDistTag = (
	version: string,
	tag: string,
	tags: Record<string, object> = { [`v${version}`]: { fixed: [fixedGroup] } },
	env: Record<string, string> = {},
) =>
	run(
		"Add dist-tag",
		{
			VERSION: version,
			TAG: tag,
			...env,
		},
		tags,
	);

describe("npm-dist-tag workflow", () => {
	it.for([
		["a missing environment", undefined, "does not exist"],
		[
			"an environment without reviewers",
			{
				protection_rules: [
					{
						type: "required_reviewers",
						prevent_self_review: true,
						reviewers: [],
					},
				],
			},
			"must require reviewers and prevent self-review",
		],
		[
			"an environment that allows self-review",
			{
				protection_rules: [
					{
						type: "required_reviewers",
						prevent_self_review: false,
						reviewers: [{ type: "User" }],
					},
				],
			},
			"must require reviewers and prevent self-review",
		],
	] as const)("rejects %s", ([, environment, error]) => {
		const result = checkEnvironment(environment);

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(
			`::error::The npm-dist-tag environment ${error}`,
		);
	});

	it("accepts an environment that requires another person to approve", () => {
		const result = checkEnvironment({
			protection_rules: [
				{
					type: "required_reviewers",
					prevent_self_review: true,
					reviewers: [{ type: "User" }],
				},
			],
		});

		expect(result.status, result.log).toBe(0);
	});

	/**
	 * npm reads an argument that starts with `-` as an option, trims the tag,
	 * and falls back to `latest` when no tag is left, so each of these would
	 * move `latest` to a pre-release.
	 *
	 * @see https://github.com/npm/cli/blob/latest/lib/commands/dist-tag.js
	 */
	it.for(["-latest", "--tag=latest", "latest ", " latest", ""])(
		'rejects tag "%s" before calling npm',
		(tag) => {
			const result = addDistTag("1.8.0-beta.13", tag);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::Tag must start with a lowercase letter",
			);
			expect(result.npmCalls).toEqual([]);
		},
	);

	it.for([
		[
			"1.8.0-beta.13",
			"Cannot tag a pre-release version (1.8.0-beta.13) as latest.",
		],
		["v1.7.30", "Version must be an exact SemVer version"],
		["1.7.30 ", "Version must be an exact SemVer version"],
		["beta", "Version must be an exact SemVer version"],
	] as const)(
		'rejects version "%s" for latest before calling npm',
		([version, error]) => {
			const result = addDistTag(version, "latest");

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(`::error::${error}`);
			expect(result.npmCalls).toEqual([]);
		},
	);

	it.for([
		["1.7.30", "latest"],
		["1.8.0-beta.13", "beta"],
		["1.6.35", "release-1.6"],
	] as const)(
		'tags every package in the fixed group of %s with "%s"',
		([version, tag]) => {
			const result = addDistTag(version, tag);

			expect(result.status, result.log).toBe(0);
			expect(result.npmCalls).toEqual([
				`dist-tag add -- fixture-core@${version} ${tag}`,
				`dist-tag add -- @fixture/plugin@${version} ${tag}`,
			]);
		},
	);

	it("reads the fixed group from the version's git tag", () => {
		const tags = {
			"v1.6.35": { fixed: [["fixture-core"]] },
			"v1.7.31": { fixed: [["fixture-core"], ["@fixture/plugin"]] },
		};
		const older = addDistTag("1.6.35", "release-1.6", tags);
		const split = addDistTag("1.7.31", "latest", tags);
		const untagged = addDistTag("1.7.32", "latest", tags);

		expect(older.status, older.log).toBe(0);
		expect(older.npmCalls).toEqual([
			"dist-tag add -- fixture-core@1.6.35 release-1.6",
		]);
		for (const result of [split, untagged]) {
			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::Cannot read one fixed group from .changeset/config.json at v",
			);
			expect(result.npmCalls).toEqual([]);
		}
	});

	it("stops at the first package npm fails to tag", () => {
		const result = addDistTag("1.7.30", "latest", undefined, {
			NPM_FAIL: "fixture-core",
		});

		expect(result.status).not.toBe(0);
		expect(result.npmCalls).toEqual([
			"dist-tag add -- fixture-core@1.7.30 latest",
		]);
	});
});
