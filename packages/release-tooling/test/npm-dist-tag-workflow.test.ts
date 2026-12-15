import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

const stepSchema = z.looseObject({
	name: z.string().optional(),
	uses: z.string().optional(),
	run: z.string().optional(),
	env: z.record(z.string(), z.string()).optional(),
	with: z.record(z.string(), z.unknown()).optional(),
});
type Step = z.infer<typeof stepSchema>;

const readYaml = (path: string) =>
	parse(readFileSync(join(repositoryRoot, path), "utf8"));

const workflow = z
	.looseObject({
		jobs: z.record(
			z.string(),
			z.looseObject({
				permissions: z.record(z.string(), z.string()).optional(),
				steps: z.array(stepSchema),
			}),
		),
	})
	.parse(readYaml(".github/workflows/npm-dist-tag.yml"));

const [checkRegistry] = z
	.looseObject({ runs: z.looseObject({ steps: z.tuple([stepSchema]) }) })
	.parse(readYaml(".github/actions/check-npm-dist-tag/action.yml")).runs.steps;

function workflowStep(job: string, name: string) {
	const step = workflow.jobs[job]?.steps.find(
		(candidate) => candidate.name === name,
	);
	if (!step) {
		throw new Error(`No step "${name}" in job "${job}"`);
	}
	return step;
}

const fakeBin = mkdtempSync(join(tmpdir(), "npm-dist-tag-bin-"));

writeFileSync(
	join(fakeBin, "npm"),
	`#!/usr/bin/env bash
echo "$*" >> "$NPM_LOG"
registry="$FIXTURES/registry.json"
case "$1 $2 $3" in
  "view -- "*) jq -e --arg name "\${3%@*}" --arg version "\${3##*@}" '.[$name].versions | index($version)' "$registry" > /dev/null ;;
  "dist-tag ls --") jq -er --arg name "$4" '.[$name]["dist-tags"] | to_entries[] | "\\(.key): \\(.value)"' "$registry" ;;
  "dist-tag add --") jq -e --arg name "\${4%@*}" 'has($name)' "$registry" > /dev/null ;;
  *) exit 99 ;;
esac
`,
);

writeFileSync(
	join(fakeBin, "gh"),
	`#!/usr/bin/env bash
path="\${*: -1}"
case "$path" in
  */environments/npm-dist-tag) file="$FIXTURES/environment.json" ;;
  *"/contents/.changeset/config.json?ref=refs/tags/"*) file="$FIXTURES/tags/\${path##*refs/tags/}.json" ;;
esac
cat "$file" 2> /dev/null || { echo "HTTP 404: Not Found" >&2; exit 1; }
`,
);

chmodSync(join(fakeBin, "npm"), 0o755);
chmodSync(join(fakeBin, "gh"), 0o755);

afterAll(() => {
	rmSync(fakeBin, { recursive: true, force: true });
});

const fixedGroup = ["fixture-core", "@fixture/plugin"];

const published = (latest: string, ...versions: string[]) => ({
	versions: [latest, ...versions],
	"dist-tags": { latest },
});

type Setup = {
	ref?: string;
	registry?: object;
	environment?: object;
	tags?: Record<string, object>;
};

/**
 * Runs a step's script with its `env` resolved from `context`, the way the
 * runner expands `${{ }}` expressions.
 */
function run(step: Step, context: Record<string, string>, setup: Setup = {}) {
	const directory = mkdtempSync(join(tmpdir(), "npm-dist-tag-run-"));
	mkdirSync(join(directory, "tags"));
	const tags = setup.tags ?? { "v1.7.30": { fixed: [fixedGroup] } };
	const files = {
		"registry.json": setup.registry ?? {},
		"environment.json": setup.environment,
		...Object.fromEntries(
			Object.entries(tags).map(([tag, config]) => [`tags/${tag}.json`, config]),
		),
	};
	for (const [file, content] of Object.entries(files)) {
		if (content) {
			writeFileSync(join(directory, file), JSON.stringify(content));
		}
	}
	for (const file of ["output", "summary", "npm.log"]) {
		writeFileSync(join(directory, file), "");
	}

	const env = Object.fromEntries(
		Object.entries(step.env ?? {}).map(([key, value]) => [
			key,
			value.replace(
				/\$\{\{\s*([\w.-]+)\s*\}\}/g,
				(_, path: string) => context[path] ?? "",
			),
		]),
	);
	const result = spawnSync(
		"bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run ?? ""],
		{
			cwd: directory,
			encoding: "utf8",
			env: {
				PATH: `${fakeBin}:${process.env.PATH}`,
				HOME: directory,
				FIXTURES: directory,
				NPM_LOG: join(directory, "npm.log"),
				GITHUB_OUTPUT: join(directory, "output"),
				GITHUB_STEP_SUMMARY: join(directory, "summary"),
				GITHUB_REPOSITORY: "better-auth/better-auth",
				GITHUB_REF: setup.ref ?? "refs/heads/main",
				...env,
			},
		},
	);

	const read = (file: string) => readFileSync(join(directory, file), "utf8");
	const outcome = {
		status: result.status,
		log: `${result.stdout}${result.stderr}`,
		output: Object.fromEntries(
			read("output")
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split(/=(.*)/s).slice(0, 2)),
		),
		summary: read("summary"),
		npmCalls: read("npm.log").split("\n").filter(Boolean),
	};
	rmSync(directory, { recursive: true, force: true });
	return outcome;
}

const checkEnvironment = (environment?: object) =>
	run(workflowStep("validate", "Check environment"), {}, { environment });

const checkRelease = (version: string, tag: string, setup?: Setup) =>
	run(
		workflowStep("validate", "Check release"),
		{
			"inputs.version": version,
			"inputs.tag": tag,
		},
		setup,
	);

const checkLatest = (registry: object, allowDowngrade = "false") =>
	run(
		checkRegistry,
		{
			"inputs.packages": JSON.stringify(fixedGroup),
			"inputs.version": "1.7.30",
			"inputs.tag": "latest",
			"inputs.allow-downgrade": allowDowngrade,
		},
		{ registry },
	);

const addDistTag = (registry: object) =>
	run(
		workflowStep("dist-tag", "Add dist-tag"),
		{
			"steps.registry.outputs.moves": JSON.stringify(fixedGroup),
			"inputs.version": "1.7.30",
			"inputs.tag": "latest",
		},
		{ registry },
	);

describe("npm-dist-tag workflow", () => {
	it.for([
		["a missing environment", undefined, "does not exist"],
		[
			"an environment without rules",
			{ protection_rules: [] },
			"must require reviewers",
		],
		[
			"an environment without reviewers",
			{ protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
			"must require reviewers",
		],
	] as const)("rejects %s", ([, environment, error]) => {
		const result = checkEnvironment(environment);

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(
			`::error::The npm-dist-tag environment ${error}`,
		);
	});

	it("accepts an environment that requires reviewers", () => {
		const result = checkEnvironment({
			protection_rules: [
				{
					type: "required_reviewers",
					reviewers: [{ type: "User" }],
				},
			],
		});

		expect(result.status, result.log).toBe(0);
	});

	/**
	 * npm reads a tag that starts with `-` as an option, trims the tag, and
	 * writes `latest` for an empty one.
	 */
	it.for([
		["1.7.30", "-latest", "Tag must be latest"],
		["1.7.30", "--foo", "Tag must be latest"],
		["1.7.30", "latest ", "Tag must be latest"],
		["1.7.30", "", "Tag must be latest"],
		["1.7.30", "vx", "Tag must be latest"],
		["v1.7.30", "latest", "Version must be an exact SemVer version"],
		["1.8.0-beta.13", "latest", "Cannot tag a pre-release version"],
		["1.7.30", "release-1.6", "release-1.6 must point at a stable 1.6.x"],
		[
			"1.8.0-beta.13",
			"release-1.8",
			"release-1.8 must point at a stable 1.8.x",
		],
	] as const)('rejects %s with tag "%s"', ([version, tag, error]) => {
		const result = checkRelease(version, tag);

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(`::error::${error}`);
		expect(result.output).toEqual({});
	});

	it("rejects a run from a branch other than main", () => {
		const result = checkRelease("1.7.30", "latest", {
			ref: "refs/heads/next",
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain("::error::Run this workflow from main.");
	});

	it.for([
		["1.7.30", "latest"],
		["1.6.35", "release-1.6"],
		["1.8.0-beta.13", "beta"],
	] as const)('accepts %s with tag "%s"', ([version, tag]) => {
		const result = checkRelease(version, tag, {
			tags: { [`v${version}`]: { fixed: [fixedGroup] } },
		});

		expect(result.status, result.log).toBe(0);
		expect(result.output).toEqual({ packages: JSON.stringify(fixedGroup) });
	});

	it("reads the one fixed group from the version's git tag", () => {
		const tags = {
			"v1.7.30": { fixed: [fixedGroup] },
			"v1.7.31": { fixed: [["fixture-core"]] },
			"v1.7.32": { fixed: [["fixture-core"], ["@fixture/plugin"]] },
		};
		const tagged = checkRelease("1.7.31", "latest", { tags });
		const split = checkRelease("1.7.32", "latest", { tags });
		const untagged = checkRelease("1.7.33", "latest", { tags });

		expect(tagged.status, tagged.log).toBe(0);
		expect(tagged.output).toEqual({ packages: '["fixture-core"]' });
		expect(split.status).not.toBe(0);
		expect(split.log).toContain(
			"::error::.changeset/config.json at v1.7.32 must have exactly one fixed group of package names.",
		);
		expect(untagged.status).not.toBe(0);
		expect(untagged.log).toContain(
			"::error::Tag v1.7.33 or its .changeset/config.json does not exist.",
		);
	});

	it("moves only packages not on the version yet, so running again finishes a partial move", () => {
		const result = checkLatest({
			"fixture-core": published("1.7.9", "1.7.30"),
			"@fixture/plugin": published("1.7.30"),
		});

		expect(result.status, result.log).toBe(0);
		expect(result.output).toEqual({ moves: '["fixture-core"]' });
		expect(result.summary).toContain("- `fixture-core`: 1.7.9 -> 1.7.30");
		expect(result.summary).toContain("- `@fixture/plugin`: already 1.7.30");
	});

	it("moves nothing when a package lacks the version", () => {
		const result = checkLatest({
			"fixture-core": published("1.7.29", "1.7.30"),
			"@fixture/plugin": published("1.7.29"),
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(
			"::error::Cannot read @fixture/plugin@1.7.30 from npm.",
		);
		expect(result.output).toEqual({});
	});

	it.for([
		["registry check", checkRegistry, "inputs.packages"],
		[
			"write",
			workflowStep("dist-tag", "Add dist-tag"),
			"steps.registry.outputs.moves",
		],
	] as const)(
		"fails before calling npm when the %s gets no package list",
		([, step, packages]) => {
			const result = run(step, {
				[packages]: "",
				"inputs.version": "1.7.30",
				"inputs.tag": "latest",
				"inputs.allow-downgrade": "false",
			});

			expect(result.status).not.toBe(0);
			expect(result.npmCalls).toEqual([]);
			expect(result.output).toEqual({});
		},
	);

	it("moves latest back only with allow_downgrade", () => {
		const registry = {
			"fixture-core": published("1.7.31", "1.7.30"),
			"@fixture/plugin": published("1.8.0", "1.7.30"),
		};
		const refused = checkLatest(registry);
		const allowed = checkLatest(registry, "true");

		expect(refused.status).not.toBe(0);
		expect(refused.log).toContain(
			"::error::latest of fixture-core is 1.7.31. Moving it back to 1.7.30 needs allow_downgrade.",
		);
		expect(refused.log).toContain(
			"::error::latest of @fixture/plugin is 1.8.0.",
		);
		expect(refused.output).toEqual({});
		expect(allowed.status, allowed.log).toBe(0);
		expect(allowed.output).toEqual({ moves: JSON.stringify(fixedGroup) });
	});

	it("ends npm options before the package and the tag it writes", () => {
		const result = addDistTag({
			"fixture-core": published("1.7.30"),
			"@fixture/plugin": published("1.7.30"),
		});

		expect(result.status, result.log).toBe(0);
		expect(result.npmCalls).toEqual([
			"dist-tag add -- fixture-core@1.7.30 latest",
			"dist-tag add -- @fixture/plugin@1.7.30 latest",
		]);
	});

	it("stops at the first failed write and says how to finish", () => {
		const result = addDistTag({
			"@fixture/plugin": published("1.7.30"),
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(
			"::error::Moving latest failed for fixture-core. Re-run this job: packages already on 1.7.30 are skipped.",
		);
		expect(result.npmCalls).toEqual([
			"dist-tag add -- fixture-core@1.7.30 latest",
		]);
	});

	it("checks the registry again in the job that holds the OIDC token", () => {
		const { validate, "dist-tag": distTag } = workflow.jobs;
		const isCheck = (step: Step) =>
			step.uses === "$/.github/actions/check-npm-dist-tag";
		const inputs = {
			version: "${{ inputs.version }}",
			tag: "${{ inputs.tag }}",
			"allow-downgrade": "${{ inputs.allow_downgrade }}",
		};

		expect(Object.keys(workflow.jobs)).toEqual(["validate", "dist-tag"]);
		expect(distTag).toMatchObject({
			needs: "validate",
			if: "inputs.dry_run == false",
			environment: "npm-dist-tag",
			"timeout-minutes": 5,
			concurrency: {
				group: "npm-dist-tag",
				"cancel-in-progress": false,
				queue: "max",
			},
		});
		expect(distTag?.permissions).toEqual({ "id-token": "write" });
		expect(distTag?.steps.map((step) => step.name ?? step.uses)).toEqual([
			expect.stringContaining("actions/setup-node@"),
			"Check registry",
			"Add dist-tag",
		]);
		expect(distTag?.steps.find(isCheck)?.with).toEqual({
			packages: "${{ needs.validate.outputs.packages }}",
			...inputs,
		});
		expect(validate?.outputs).toEqual({
			packages: "${{ steps.release.outputs.packages }}",
		});
		expect(validate?.steps.find(isCheck)?.with).toEqual({
			packages: "${{ steps.release.outputs.packages }}",
			...inputs,
		});
	});
});
