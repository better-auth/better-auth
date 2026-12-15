import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

const workflowSchema = z.looseObject({
	jobs: z.record(
		z.string(),
		z.looseObject({
			concurrency: z.unknown().optional(),
			if: z.string().optional(),
			needs: z.union([z.string(), z.array(z.string())]).optional(),
			environment: z.string().optional(),
			"timeout-minutes": z.number().optional(),
			permissions: z.record(z.string(), z.string()).optional(),
			steps: z.array(
				z.looseObject({
					name: z.string().optional(),
					run: z.string().optional(),
				}),
			),
		}),
	),
});

const workflow = workflowSchema.parse(
	parse(
		readFileSync(
			join(repositoryRoot, ".github/workflows/npm-dist-tag.yml"),
			"utf8",
		),
	),
);

const fakeBin = mkdtempSync(join(tmpdir(), "npm-dist-tag-bin-"));

// Serves `view` from $FIXTURES/registry.json and records every call. It accepts
// only argv shapes that real npm parses as intended: options after `--` become
// positional arguments, so `view -- <name> dist-tags --json` prints no JSON.
writeFileSync(
	join(fakeBin, "npm"),
	`#!/usr/bin/env bash
printf '[%s]' "$@" >> "$NPM_LOG"
echo >> "$NPM_LOG"
registry="$FIXTURES/registry.json"
if [[ $# -eq 1 && "$1" == "--version" ]]; then
  echo "\${NPM_VERSION:-11.21.3}"
  exit 0
fi
if [[ $# -eq 4 && "$1 $2 $4" == "view -- version" ]]; then
  if jq -er --arg name "\${3%@*}" --arg version "\${3##*@}" '(.[$name].versions // []) | if index($version) == null then empty else $version end' "$registry"; then
    exit 0
  fi
  echo "npm error code E404" >&2
  exit 1
fi
if [[ $# -eq 5 && "$1 $2 $3 $5" == "view --json -- dist-tags" ]]; then
  jq -c --arg name "$4" '.[$name]["dist-tags"] // {}' "$registry"
  exit 0
fi
if [[ $# -eq 5 && "$1 $2 $3" == "dist-tag add --" ]]; then
  exit 0
fi
echo "unexpected npm call: $*" >&2
exit 99
`,
);

// Serves environments from env vars and tagged files from $FIXTURES/tags/<tag>.json.
writeFileSync(
	join(fakeBin, "gh"),
	`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
path="\${*: -1}"
case "$path" in
  */deployment-branch-policies) body="$GH_BRANCHES" ;;
  */environments/*) body="$GH_ENVIRONMENT" ;;
  *"/contents/.changeset/config.json?ref=refs/tags/"*)
    file="$FIXTURES/tags/\${path##*refs/tags/}.json"
    body="$(cat "$file" 2> /dev/null)" ;;
  *) body="" ;;
esac
if [[ -z "$body" ]]; then
  echo "HTTP 404: Not Found" >&2
  exit 1
fi
printf '%s' "$body"
`,
);

chmodSync(join(fakeBin, "npm"), 0o755);
chmodSync(join(fakeBin, "gh"), 0o755);

afterAll(() => {
	rmSync(fakeBin, { recursive: true, force: true });
});

const fixedGroup = ["fixture-core", "@fixture/plugin", "fixture-cli"] as const;
const changesetConfig = { fixed: [fixedGroup] };

type Registry = Record<
	string,
	{ versions: string[]; "dist-tags": Record<string, string> }
>;

type Fixtures = {
	tags?: Record<string, unknown>;
	registry?: Registry;
};

function registryOf(
	versions: string[],
	distTags: Record<string, string>,
): Registry {
	return Object.fromEntries(
		fixedGroup.map((name) => [name, { versions, "dist-tags": distTags }]),
	);
}

const defaultRegistry = registryOf(
	["1.6.35", "1.7.29", "1.7.30", "1.8.0-beta.13"],
	{ latest: "1.7.29", beta: "1.8.0-beta.13", "release-1.6": "1.6.35" },
);

const defaultTags = {
	"v1.6.35": changesetConfig,
	"v1.7.29": changesetConfig,
	"v1.7.30": changesetConfig,
	"v1.8.0-beta.13": changesetConfig,
};

function stepScript(name: string) {
	const step = Object.values(workflow.jobs)
		.flatMap((job) => job.steps)
		.find((candidate) => candidate.name === name);
	if (!step?.run) {
		throw new Error(`Step "${name}" has no run script`);
	}
	return step.run;
}

function runStep(
	name: string,
	env: Record<string, string>,
	fixtures: Fixtures = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "npm-dist-tag-run-"));
	const fixtureDirectory = join(directory, "fixtures");
	mkdirSync(join(fixtureDirectory, "tags"), { recursive: true });
	writeFileSync(
		join(fixtureDirectory, "registry.json"),
		JSON.stringify(fixtures.registry ?? defaultRegistry),
	);
	for (const [tag, config] of Object.entries(fixtures.tags ?? defaultTags)) {
		writeFileSync(
			join(fixtureDirectory, "tags", `${tag}.json`),
			JSON.stringify(config),
		);
	}
	const files = {
		output: join(directory, "output"),
		summary: join(directory, "summary"),
		npmLog: join(directory, "npm.log"),
		ghLog: join(directory, "gh.log"),
	};
	for (const file of Object.values(files)) {
		writeFileSync(file, "");
	}

	const result = spawnSync(
		"bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(name)],
		{
			cwd: directory,
			encoding: "utf8",
			env: {
				PATH: `${fakeBin}:${process.env.PATH}`,
				HOME: directory,
				FIXTURES: fixtureDirectory,
				GITHUB_OUTPUT: files.output,
				GITHUB_STEP_SUMMARY: files.summary,
				GITHUB_REPOSITORY: "better-auth/better-auth",
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: "0000000000000000000000000000000000000000",
				GITHUB_TRIGGERING_ACTOR: "maintainer",
				NPM_LOG: files.npmLog,
				GH_LOG: files.ghLog,
				...env,
			},
		},
	);

	const lines = (file: string) =>
		readFileSync(file, "utf8").split("\n").filter(Boolean);
	const outcome = {
		status: result.status,
		log: `${result.stdout}${result.stderr}`,
		output: readFileSync(files.output, "utf8"),
		summary: readFileSync(files.summary, "utf8"),
		npmCalls: lines(files.npmLog),
		ghCalls: lines(files.ghLog),
	};
	rmSync(directory, { recursive: true, force: true });
	return outcome;
}

const writes = (calls: string[]) =>
	calls.filter((call) => call.startsWith("[dist-tag]"));

const plan = (
	input: {
		version: string;
		tag: string;
		ref?: string;
		allowDowngrade?: boolean;
	},
	fixtures?: Fixtures,
) =>
	runStep(
		"Plan dist-tag change",
		{
			VERSION: input.version,
			TAG: input.tag,
			DRY_RUN: "true",
			ALLOW_DOWNGRADE: String(input.allowDowngrade ?? false),
			...(input.ref ? { GITHUB_REF: input.ref } : {}),
		},
		fixtures,
	);

// Feeds the plan's outputs to the write step the way `needs.validate.outputs` does.
function planOutputs(output: string) {
	const values = Object.fromEntries(
		output
			.split("\n")
			.filter(Boolean)
			.map((line) => [
				line.slice(0, line.indexOf("=")),
				line.slice(line.indexOf("=") + 1),
			]),
	);
	return {
		PACKAGES: values.packages ?? "",
		VERSION: values.version ?? "",
		TAG: values.tag ?? "",
		PLANNED: values.current ?? "",
	};
}

const add = (env: Record<string, string>, fixtures?: Fixtures) =>
	runStep("Add dist-tag", env, fixtures);

const plannedFor = (tag: string, registry: Registry = defaultRegistry) =>
	JSON.stringify(
		Object.fromEntries(
			fixedGroup.map((name) => [
				name,
				registry[name]?.["dist-tags"][tag] ?? "",
			]),
		),
	);

// Both steps check the values npm will receive, so both share these cases.
const invalidInputs = [
	{
		name: "a pre-release version on latest",
		input: { version: "1.8.0-beta.13", tag: "latest" },
		error: "Cannot tag a pre-release version (1.8.0-beta.13) as latest.",
	},
	{
		name: "a release line tag on another line's version",
		input: { version: "1.7.30", tag: "release-1.6" },
		error: "release-1.6 must point at a stable 1.6.x version.",
	},
	{
		name: "a release line tag on a pre-release version",
		input: { version: "1.8.0-beta.13", tag: "release-1.8" },
		error: "release-1.8 must point at a stable 1.8.x version.",
	},
	...[
		"v1.7.30",
		"1.7.30+build",
		"01.7.30",
		"^1.7.0",
		"1.7.30/../../main",
		"1.7.30 ",
		"1.7.30\n",
		"--tag=latest",
		"1.8.0-beta.01",
		"",
	].map((version) => ({
		name: `the version ${JSON.stringify(version)}`,
		input: { version, tag: "beta" },
		error: "Version must be an exact SemVer version",
	})),
	...[
		"--tag=latest",
		"-latest",
		"Latest",
		"latest ",
		" latest",
		"latest\n",
		"",
		"x",
		"vx",
		"vnext",
		"1.7",
		"release-1.7.0",
		"release-01.7",
	].map((tag) => ({
		name: `the tag ${JSON.stringify(tag)}`,
		input: { version: "1.7.30", tag },
		error: "Tag must be latest, release-<major>.<minor>",
	})),
];

describe("npm-dist-tag workflow", () => {
	describe("Plan dist-tag change", () => {
		it.each([
			{ version: "1.7.30", tag: "latest" },
			{ version: "1.7.29", tag: "latest" },
			{ version: "1.8.0-beta.13", tag: "beta" },
			{ version: "1.8.0-beta.13", tag: "canary" },
			{ version: "1.6.35", tag: "release-1.6" },
		])("plans $tag -> $version for the fixed group at v$version", (input) => {
			const result = plan(input);

			expect(result.status, result.log).toBe(0);
			expect(result.output).toBe(
				`packages=${JSON.stringify(fixedGroup)}\nversion=${input.version}\ntag=${input.tag}\ncurrent=${plannedFor(input.tag)}\n`,
			);
			expect(result.ghCalls).toEqual([
				`api -H Accept: application/vnd.github.raw+json repos/better-auth/better-auth/contents/.changeset/config.json?ref=refs/tags/v${input.version}`,
			]);
			expect(result.npmCalls).toEqual([
				...fixedGroup.map(
					(name) => `[view][--][${name}@${input.version}][version]`,
				),
				...fixedGroup.map((name) => `[view][--json][--][${name}][dist-tags]`),
			]);
		});

		it("shows each package's current and new version as the dry-run output", () => {
			const result = plan({ version: "1.7.30", tag: "latest" });

			expect(result.status, result.log).toBe(0);
			expect(result.summary).toContain("Dry run: true.");
			expect(result.summary).toContain("Allow downgrade: false.");
			for (const name of fixedGroup) {
				expect(result.summary).toContain(`\`${name}\`: 1.7.29 -> 1.7.30`);
			}
		});

		it("reads the package set from the version's tag, not from main", () => {
			const olderGroup = fixedGroup.slice(0, 1);
			const result = plan(
				{ version: "1.6.35", tag: "release-1.6" },
				{ tags: { ...defaultTags, "v1.6.35": { fixed: [olderGroup] } } },
			);

			expect(result.status, result.log).toBe(0);
			expect(result.output).toContain(
				`packages=${JSON.stringify(olderGroup)}\n`,
			);
		});

		it("rejects a version whose git tag does not exist", () => {
			const result = plan(
				{ version: "1.7.30", tag: "latest" },
				{ tags: { "v1.7.29": changesetConfig } },
			);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::Tag v1.7.30 or its .changeset/config.json does not exist.",
			);
			expect(result.output).toBe("");
			expect(result.npmCalls).toEqual([]);
		});

		it.each([
			{ name: "no fixed group", config: {} },
			{ name: "an empty fixed list", config: { fixed: [] } },
			{ name: "an empty fixed group", config: { fixed: [[]] } },
			{
				name: "two fixed groups",
				config: { fixed: [fixedGroup.slice(0, 1), fixedGroup.slice(1)] },
			},
			{
				name: "a flag-shaped package name",
				config: { fixed: [[...fixedGroup, "--registry=https://example.com"]] },
			},
		])("rejects a tagged config with $name", ({ config }) => {
			const result = plan(
				{ version: "1.7.30", tag: "latest" },
				{ tags: { "v1.7.30": config } },
			);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::.changeset/config.json at v1.7.30 must have exactly one fixed group of package names.",
			);
			expect(result.output).toBe("");
			expect(result.npmCalls).toEqual([]);
		});

		it("changes nothing when one package lacks the version", () => {
			const unpublished = fixedGroup[2];
			const result = plan(
				{ version: "1.7.30", tag: "latest" },
				{
					registry: {
						...defaultRegistry,
						[unpublished]: {
							versions: ["1.7.29"],
							"dist-tags": { latest: "1.7.29" },
						},
					},
				},
			);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				`::error::1.7.30 is not published for: ${unpublished}. Nothing was changed.`,
			);
			expect(result.output).toBe("");
			expect(writes(result.npmCalls)).toEqual([]);
		});

		describe.each([
			{ name: "a higher stable version", current: "1.7.31" },
			{ name: "a higher pre-release", current: "1.8.0-beta.1" },
			{ name: "a higher major", current: "2.0.0" },
		])("when latest is $name", ({ current }) => {
			const [ahead] = fixedGroup;
			const fixtures = {
				registry: {
					...defaultRegistry,
					[ahead]: {
						versions: ["1.7.30", current],
						"dist-tags": { latest: current },
					},
				},
			};

			it("refuses to move latest back", () => {
				const result = plan({ version: "1.7.30", tag: "latest" }, fixtures);

				expect(result.status).not.toBe(0);
				expect(result.log).toContain(
					`::error::latest of ${ahead} is ${current}. Moving it back to 1.7.30 needs allow_downgrade.`,
				);
				expect(result.output).toBe("");
			});

			it("moves latest back with allow_downgrade and shows it to approvers", () => {
				const result = plan(
					{ version: "1.7.30", tag: "latest", allowDowngrade: true },
					fixtures,
				);

				expect(result.status, result.log).toBe(0);
				expect(result.output).toContain(
					`current=${plannedFor("latest", fixtures.registry)}\n`,
				);
				expect(result.summary).toContain("Allow downgrade: true.");
				expect(result.summary).toContain(`\`${ahead}\`: ${current} -> 1.7.30`);
			});
		});

		it.each([false, true])(
			"rejects a current latest that is not a SemVer version (allow_downgrade %s)",
			(allowDowngrade) => {
				const [odd] = fixedGroup;
				const result = plan(
					{ version: "1.7.30", tag: "latest", allowDowngrade },
					{
						registry: {
							...defaultRegistry,
							[odd]: { versions: ["1.7.30"], "dist-tags": { latest: "next" } },
						},
					},
				);

				expect(result.status).not.toBe(0);
				expect(result.log).toContain(
					`::error::latest of ${odd} is next, which is not a SemVer version.`,
				);
				expect(result.output).toBe("");
			},
		);

		it("rejects a run from a branch other than main before reading the tag", () => {
			const result = plan({
				version: "1.7.30",
				tag: "latest",
				ref: "refs/heads/next",
			});

			expect(result.status).not.toBe(0);
			expect(result.log).toContain("::error::Run this workflow from main.");
			expect(result.ghCalls).toEqual([]);
			expect(result.npmCalls).toEqual([]);
		});

		it.each(invalidInputs)(
			"rejects $name before reading the tag",
			({ input, error }) => {
				const result = plan(input);

				expect(result.status).not.toBe(0);
				expect(result.log).toContain(`::error::${error}`);
				expect(result.output).toBe("");
				expect(result.ghCalls).toEqual([]);
				expect(result.npmCalls).toEqual([]);
			},
		);

		it("rejects a pre-release version on latest even with allow_downgrade", () => {
			const result = plan({
				version: "1.8.0-beta.13",
				tag: "latest",
				allowDowngrade: true,
			});

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::Cannot tag a pre-release version (1.8.0-beta.13) as latest.",
			);
			expect(result.npmCalls).toEqual([]);
		});
	});

	describe("Check environment protection", () => {
		const protectedEnvironment = {
			can_admins_bypass: false,
			deployment_branch_policy: {
				protected_branches: false,
				custom_branch_policies: true,
			},
			protection_rules: [
				{
					type: "required_reviewers",
					prevent_self_review: true,
					reviewers: [{ type: "User", reviewer: { login: "maintainer" } }],
				},
			],
		};
		const mainOnly = {
			total_count: 1,
			branch_policies: [{ type: "branch", name: "main" }],
		};
		const check = (environment: unknown, branches: unknown = mainOnly) =>
			runStep("Check environment protection", {
				GH_ENVIRONMENT:
					environment === undefined ? "" : JSON.stringify(environment),
				GH_BRANCHES: JSON.stringify(branches),
			});

		it("accepts a protected environment that deploys from main only", () => {
			const result = check(protectedEnvironment);

			expect(result.status, result.log).toBe(0);
		});

		it("rejects a missing environment", () => {
			const result = check(undefined);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::The npm-dist-tag environment does not exist.",
			);
		});

		it.each([
			{
				name: "admin bypass",
				environment: { ...protectedEnvironment, can_admins_bypass: true },
			},
			{
				name: "self-review",
				environment: {
					...protectedEnvironment,
					protection_rules: [
						{
							...protectedEnvironment.protection_rules[0],
							prevent_self_review: false,
						},
					],
				},
			},
			{
				name: "no reviewers",
				environment: {
					...protectedEnvironment,
					protection_rules: [
						{ ...protectedEnvironment.protection_rules[0], reviewers: [] },
					],
				},
			},
			{
				name: "only a wait timer",
				environment: {
					...protectedEnvironment,
					protection_rules: [{ type: "wait_timer", wait_timer: 5 }],
				},
			},
			{
				name: "no branch policy",
				environment: {
					...protectedEnvironment,
					deployment_branch_policy: null,
				},
			},
			{
				name: "a protected-branches policy",
				environment: {
					...protectedEnvironment,
					deployment_branch_policy: {
						protected_branches: true,
						custom_branch_policies: false,
					},
				},
			},
		])("rejects an environment with $name", ({ environment }) => {
			const result = check(environment);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::The npm-dist-tag environment must require reviewers, prevent self-review, and block admin bypass.",
			);
		});

		it.each([
			{
				name: "release branches",
				branches: [
					{ type: "branch", name: "main" },
					{ type: "branch", name: "v*.*.x" },
				],
			},
			{ name: "a tag named main", branches: [{ type: "tag", name: "main" }] },
			{ name: "a wildcard", branches: [{ type: "branch", name: "*" }] },
			{ name: "no branches", branches: [] },
		])("rejects a branch policy with $name", ({ branches }) => {
			const result = check(protectedEnvironment, {
				total_count: branches.length,
				branch_policies: branches,
			});

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				"::error::The npm-dist-tag environment must deploy from main only.",
			);
		});
	});

	describe("the job that holds the OIDC token", () => {
		const privileged = Object.entries(workflow.jobs).filter(
			([, job]) => job.permissions?.["id-token"] === "write",
		);

		it("is the only job, and the only one with an environment", () => {
			const withEnvironment = Object.entries(workflow.jobs).filter(
				([, job]) => job.environment !== undefined,
			);

			expect(privileged).toHaveLength(1);
			expect(withEnvironment.map(([id]) => id)).toEqual(
				privileged.map(([id]) => id),
			);
		});

		it.each(privileged)(
			"%s waits for the plan and approval, times out, and has no other permission",
			(_, job) => {
				expect(job.needs).toBe("validate");
				expect(job.environment).toBe("npm-dist-tag");
				expect(job["timeout-minutes"]).toBeGreaterThan(0);
				expect(job.permissions).toEqual({ "id-token": "write" });
			},
		);

		it.each(privileged)("%s runs only when dry_run is false", (_, job) => {
			expect(job.if).toBe("inputs.dry_run == false");
		});

		it.each(privileged)("%s never overlaps another write", (_, job) => {
			expect(job.concurrency).toEqual({
				group: "npm-dist-tag",
				"cancel-in-progress": false,
				queue: "max",
			});
		});
	});

	describe("Add dist-tag", () => {
		const latest = planOutputs(
			plan({ version: "1.7.30", tag: "latest" }).output,
		);

		it("plans the values the write step receives", () => {
			expect(latest).toEqual({
				PACKAGES: JSON.stringify(fixedGroup),
				VERSION: "1.7.30",
				TAG: "latest",
				PLANNED: plannedFor("latest"),
			});
		});

		it.each(["true", "false", ""])(
			"re-reads the registry, then tags every package after -- (DRY_RUN=%j in the environment)",
			(dryRun) => {
				const result = add({ ...latest, DRY_RUN: dryRun });

				expect(result.status, result.log).toBe(0);
				expect(result.npmCalls).toEqual([
					"[--version]",
					...fixedGroup.flatMap((name) => [
						`[view][--][${name}@1.7.30][version]`,
						`[view][--json][--][${name}][dist-tags]`,
					]),
					...fixedGroup.map(
						(name) => `[dist-tag][add][--][${name}@1.7.30][latest]`,
					),
				]);
			},
		);

		it("writes the rollback that allow_downgrade planned", () => {
			const registry = registryOf(["1.7.30", "1.7.31"], { latest: "1.7.31" });
			const rollback = planOutputs(
				plan(
					{ version: "1.7.30", tag: "latest", allowDowngrade: true },
					{ registry },
				).output,
			);

			const result = add(rollback, { registry });

			expect(result.status, result.log).toBe(0);
			expect(writes(result.npmCalls)).toEqual(
				fixedGroup.map((name) => `[dist-tag][add][--][${name}@1.7.30][latest]`),
			);
		});

		/**
		 * A run can wait for approval, or its job can be re-run, long after the plan.
		 */
		it.each([
			{
				name: "latest moved after the plan",
				registry: registryOf(["1.7.29", "1.7.30", "1.7.31"], {
					latest: "1.7.31",
				}),
				error: `::error::latest changed since the plan for: ${fixedGroup.map((name) => `${name} (planned 1.7.29, now 1.7.31)`).join(" ")}. Nothing was changed. Dispatch again.`,
			},
			{
				name: "one package's latest moved after the plan",
				registry: {
					...defaultRegistry,
					[fixedGroup[1]]: {
						versions: ["1.7.30"],
						"dist-tags": { latest: "1.7.30" },
					},
				},
				error: `::error::latest changed since the plan for: ${fixedGroup[1]} (planned 1.7.29, now 1.7.30). Nothing was changed.`,
			},
			{
				name: "latest was removed after the plan",
				registry: registryOf(["1.7.29", "1.7.30"], {}),
				error: `(planned 1.7.29, now none)`,
			},
			{
				name: "the version was unpublished after the plan",
				registry: {
					...defaultRegistry,
					[fixedGroup[2]]: {
						versions: ["1.7.29"],
						"dist-tags": { latest: "1.7.29" },
					},
				},
				error: `::error::1.7.30 is not published for: ${fixedGroup[2]}. Nothing was changed.`,
			},
		])("writes nothing when $name", ({ registry, error }) => {
			const result = add(latest, { registry });

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(error);
			expect(writes(result.npmCalls)).toEqual([]);
		});

		it.each([
			{ name: "no tag yet", planned: "", now: "1.8.0-beta.13" },
			{ name: "tag removed", planned: "1.8.0-beta.12", now: "" },
		])(
			"writes nothing when a channel tag differs from the plan ($name)",
			({ planned, now }) => {
				const result = add(
					{
						PACKAGES: JSON.stringify(fixedGroup),
						VERSION: "1.8.0-beta.13",
						TAG: "beta",
						PLANNED: JSON.stringify(
							Object.fromEntries(fixedGroup.map((name) => [name, planned])),
						),
					},
					{
						registry: registryOf(["1.8.0-beta.13"], now ? { beta: now } : {}),
					},
				);

				expect(result.status).not.toBe(0);
				expect(result.log).toContain("::error::beta changed since the plan");
				expect(writes(result.npmCalls)).toEqual([]);
			},
		);

		it.each([
			{ name: "packages", env: { ...latest, PACKAGES: "" } },
			{ name: "an empty package list", env: { ...latest, PACKAGES: "[]" } },
			{ name: "the planned tags", env: { ...latest, PLANNED: "" } },
		])("does not call npm without $name", ({ env }) => {
			const result = add(env);

			expect(result.status).not.toBe(0);
			expect(result.log).toContain("::error::Validated inputs are missing.");
			expect(result.npmCalls).toEqual([]);
		});

		it("writes nothing when a planned value is missing for a package", () => {
			const result = add({
				...latest,
				PLANNED: JSON.stringify({ [fixedGroup[0]]: "1.7.29" }),
			});

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(
				`${fixedGroup[1]} (planned unknown, now 1.7.29)`,
			);
			expect(writes(result.npmCalls)).toEqual([]);
		});

		it.each(["11.20.0", "10.9.4"])(
			"writes nothing with npm %s, which cannot use trusted publishing for dist-tag",
			(npmVersion) => {
				const result = add({ ...latest, NPM_VERSION: npmVersion });

				expect(result.status).not.toBe(0);
				expect(result.log).toContain(
					`::error::npm ${npmVersion} cannot use trusted publishing for dist-tag.`,
				);
				expect(result.npmCalls).toEqual(["[--version]"]);
			},
		);

		it.each(invalidInputs)(
			"rejects $name before calling npm",
			({ input, error }) => {
				const result = add({
					PACKAGES: JSON.stringify(fixedGroup),
					VERSION: input.version,
					TAG: input.tag,
					PLANNED: plannedFor(input.tag),
				});

				expect(result.status).not.toBe(0);
				expect(result.log).toContain(`::error::${error}`);
				expect(result.npmCalls).toEqual([]);
			},
		);
	});

	/**
	 * npm reads a tag that starts with `-` as an option, trims the tag, and falls
	 * back to `latest` for an empty one. These run the real npm against a local
	 * registry.
	 */
	describe("tags the real npm turns into latest", () => {
		const requests: string[] = [];
		const server = createServer((request, response) => {
			requests.push(`${request.method} ${request.url}`);
			request.resume();
			response.setHeader("content-type", "application/json");
			response.end(
				JSON.stringify(
					request.method === "GET"
						? { latest: "1.7.29", beta: "1.8.0-beta.12" }
						: { ok: true },
				),
			);
		});
		const home = mkdtempSync(join(tmpdir(), "npm-dist-tag-home-"));

		beforeAll(async () => {
			await new Promise<void>((done) =>
				server.listen(0, "127.0.0.1", () => done()),
			);
			const { port } = server.address() as AddressInfo;
			writeFileSync(
				join(home, ".npmrc"),
				`registry=http://127.0.0.1:${port}/\n//127.0.0.1:${port}/:_authToken=test\nupdate-notifier=false\n`,
			);
		});

		beforeEach(() => {
			requests.length = 0;
		});

		afterAll(async () => {
			await new Promise((done) => server.close(done));
			rmSync(home, { recursive: true, force: true });
		});

		// Async, so the in-process registry can answer while npm runs.
		const run = (script: string, env: Record<string, string>) =>
			new Promise<{ status: number | null; log: string }>((done) => {
				const child = spawn(
					"bash",
					["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
					{
						cwd: home,
						env: { PATH: process.env.PATH, HOME: home, ...env },
					},
				);
				let log = "";
				child.stdout.on("data", (chunk) => {
					log += chunk;
				});
				child.stderr.on("data", (chunk) => {
					log += chunk;
				});
				child.on("close", (status) => done({ status, log }));
			});

		it.each([
			{ argv: '"$SPEC" "$TAG"', tag: "-latest" },
			{ argv: '"$SPEC" "$TAG"', tag: "--foo" },
			{ argv: '-- "$SPEC" "$TAG"', tag: "latest " },
			{ argv: '-- "$SPEC" "$TAG"', tag: "" },
		])(
			"npm dist-tag add $argv with the tag $tag writes latest",
			async ({ argv, tag }) => {
				const result = await run(`npm dist-tag add ${argv}`, {
					SPEC: "fixture-core@1.8.0-beta.13",
					TAG: tag,
				});

				expect(result.status, result.log).toBe(0);
				expect(requests).toContain(
					"PUT /-/package/fixture-core/dist-tags/latest",
				);
			},
		);

		it.each(["-latest", "--foo", "latest ", ""])(
			"the workflow never sends the tag %j to npm",
			async (tag) => {
				const env = {
					VERSION: "1.8.0-beta.13",
					TAG: tag,
					GITHUB_REF: "refs/heads/main",
					PACKAGES: JSON.stringify(["fixture-core"]),
					PLANNED: JSON.stringify({ "fixture-core": "1.7.29" }),
				};

				const planned = await run(stepScript("Plan dist-tag change"), env);
				const written = await run(stepScript("Add dist-tag"), env);

				expect(planned.status).not.toBe(0);
				expect(planned.log).toContain("::error::Tag must be latest");
				expect(written.status).not.toBe(0);
				expect(written.log).toContain("::error::Tag must be latest");
				expect(requests).toEqual([]);
			},
		);
	});
});
