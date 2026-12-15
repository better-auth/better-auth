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

const workflowSchema = z.looseObject({
	jobs: z.record(
		z.string(),
		z.looseObject({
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
  echo 11.21.3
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

const fixedGroup = ["fixture-core", "@fixture/plugin"];
const changesetConfig = { fixed: [fixedGroup] };

const defaultRegistry = Object.fromEntries(
	fixedGroup.map((name) => [
		name,
		{
			versions: ["1.7.29", "1.7.30", "1.8.0-beta.13"],
			"dist-tags": { latest: "1.7.29" },
		},
	]),
);

const latestAhead = {
	...defaultRegistry,
	"fixture-core": {
		versions: ["1.7.30", "1.7.31"],
		"dist-tags": { latest: "1.7.31" },
	},
};

const unpublished = {
	...defaultRegistry,
	"@fixture/plugin": {
		versions: ["1.7.29"],
		"dist-tags": { latest: "1.7.29" },
	},
};

type Fixtures = {
	registry?: typeof defaultRegistry;
	tags?: Record<string, unknown>;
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
	mkdirSync(join(directory, "tags"));
	writeFileSync(
		join(directory, "registry.json"),
		JSON.stringify(fixtures.registry ?? defaultRegistry),
	);
	const tags = fixtures.tags ?? {
		"v1.7.30": changesetConfig,
		"v1.8.0-beta.13": changesetConfig,
	};
	for (const [tag, config] of Object.entries(tags)) {
		writeFileSync(
			join(directory, "tags", `${tag}.json`),
			JSON.stringify(config),
		);
	}
	const output = join(directory, "output");
	const npmLog = join(directory, "npm.log");
	writeFileSync(output, "");
	writeFileSync(npmLog, "");

	const result = spawnSync(
		"bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(name)],
		{
			cwd: directory,
			encoding: "utf8",
			env: {
				PATH: `${fakeBin}:${process.env.PATH}`,
				HOME: directory,
				FIXTURES: directory,
				NPM_LOG: npmLog,
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: join(directory, "summary"),
				GITHUB_REPOSITORY: "better-auth/better-auth",
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: "0000000000000000000000000000000000000000",
				GITHUB_TRIGGERING_ACTOR: "maintainer",
				DRY_RUN: "true",
				ALLOW_DOWNGRADE: "false",
				...env,
			},
		},
	);

	const outcome = {
		status: result.status,
		log: `${result.stdout}${result.stderr}`,
		output: readFileSync(output, "utf8"),
		npmCalls: readFileSync(npmLog, "utf8").split("\n").filter(Boolean),
	};
	rmSync(directory, { recursive: true, force: true });
	return outcome;
}

const plan = (env: Record<string, string>, fixtures?: Fixtures) =>
	runStep("Plan dist-tag change", env, fixtures);

const add = (env: Record<string, string>, fixtures?: Fixtures) =>
	runStep("Add dist-tag", env, fixtures);

describe("npm-dist-tag workflow", () => {
	it("rejects a run from a ref other than main", () => {
		const result = plan({
			VERSION: "1.7.30",
			TAG: "latest",
			GITHUB_REF: "refs/heads/next",
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain("::error::Run this workflow from main.");
	});

	/**
	 * npm reads a tag that starts with `-` as an option, trims the tag, and falls
	 * back to `latest` for an empty one.
	 */
	it.for([
		{
			version: "1.7.30",
			tag: "-latest",
			error: "Tag must be latest",
		},
		{
			version: "1.7.30",
			tag: "--foo",
			error: "Tag must be latest",
		},
		{
			version: "1.7.30",
			tag: "latest ",
			error: "Tag must be latest",
		},
		{
			version: "1.7.30",
			tag: "",
			error: "Tag must be latest",
		},
		{
			version: "1.8.0-beta.13",
			tag: "latest",
			error: "Cannot tag a pre-release version (1.8.0-beta.13) as latest.",
		},
		{
			version: "1.7.30",
			tag: "release-1.6",
			error: "release-1.6 must point at a stable 1.6.x version.",
		},
		{
			version: "1.8.0-beta.13",
			tag: "release-1.8",
			error: "release-1.8 must point at a stable 1.8.x version.",
		},
	])(
		'rejects "$tag" on $version before any npm call, even with allow_downgrade',
		({ version, tag, error }) => {
			const result = plan({
				VERSION: version,
				TAG: tag,
				ALLOW_DOWNGRADE: "true",
			});

			expect(result.status).not.toBe(0);
			expect(result.log).toContain(`::error::${error}`);
			expect(result.npmCalls).toEqual([]);
		},
	);

	it("reads the package set from .changeset/config.json at the version's git tag", () => {
		const tagged = plan(
			{
				VERSION: "1.7.30",
				TAG: "latest",
			},
			{
				tags: { "v1.7.30": { fixed: [["fixture-core"]] } },
			},
		);
		const untagged = plan(
			{
				VERSION: "1.7.30",
				TAG: "latest",
			},
			{
				tags: {},
			},
		);

		expect(tagged.status, tagged.log).toBe(0);
		expect(tagged.output).toContain('packages=["fixture-core"]\n');
		expect(untagged.status).not.toBe(0);
		expect(untagged.log).toContain(
			"::error::Tag v1.7.30 or its .changeset/config.json does not exist.",
		);
	});

	it("plans nothing when one package lacks the version", () => {
		const result = plan(
			{
				VERSION: "1.7.30",
				TAG: "latest",
			},
			{
				registry: unpublished,
			},
		);

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(
			"::error::1.7.30 is not published for: @fixture/plugin. Nothing was changed.",
		);
		expect(result.output).toBe("");
	});

	it("moves latest to a lower version only with allow_downgrade", () => {
		const refused = plan(
			{
				VERSION: "1.7.30",
				TAG: "latest",
			},
			{
				registry: latestAhead,
			},
		);
		const allowed = plan(
			{
				VERSION: "1.7.30",
				TAG: "latest",
				ALLOW_DOWNGRADE: "true",
			},
			{
				registry: latestAhead,
			},
		);

		expect(refused.status).not.toBe(0);
		expect(refused.log).toContain(
			"::error::latest of fixture-core is 1.7.31. Moving it back to 1.7.30 needs allow_downgrade.",
		);
		expect(allowed.status, allowed.log).toBe(0);
	});

	/**
	 * A run can wait for approval, or its job can be re-run, long after the plan.
	 */
	it.for([
		{
			name: "latest moved",
			registry: latestAhead,
			error:
				"::error::latest changed since the plan for: fixture-core (planned 1.7.29, now 1.7.31). Nothing was changed.",
		},
		{
			name: "the version was unpublished",
			registry: unpublished,
			error:
				"::error::1.7.30 is not published for: @fixture/plugin. Nothing was changed.",
		},
	])("writes nothing when $name after the plan", ({ registry, error }) => {
		const result = add(
			{
				PACKAGES: JSON.stringify(fixedGroup),
				VERSION: "1.7.30",
				TAG: "latest",
				PLANNED: JSON.stringify({
					"fixture-core": "1.7.29",
					"@fixture/plugin": "1.7.29",
				}),
			},
			{
				registry,
			},
		);

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(error);
		expect(
			result.npmCalls.filter((call) => call.startsWith("[dist-tag]")),
		).toEqual([]);
	});

	it("never calls npm from the write step with an empty tag", () => {
		const result = add({
			PACKAGES: JSON.stringify(fixedGroup),
			VERSION: "1.7.30",
			TAG: "",
			PLANNED: JSON.stringify({
				"fixture-core": "",
				"@fixture/plugin": "",
			}),
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain("::error::Validated inputs are missing.");
		expect(result.npmCalls).toEqual([]);
	});

	const requiredReviewers = {
		type: "required_reviewers",
		prevent_self_review: true,
		reviewers: [{ type: "User", reviewer: { login: "maintainer" } }],
	};
	const protectedEnvironment = {
		can_admins_bypass: false,
		deployment_branch_policy: { custom_branch_policies: true },
		protection_rules: [requiredReviewers],
	};
	const weak =
		"::error::The npm-dist-tag environment must require reviewers, prevent self-review, and block admin bypass.";

	it.for([
		{
			name: "does not exist",
			env: { GH_ENVIRONMENT: "" },
			error: "::error::The npm-dist-tag environment does not exist.",
		},
		{
			name: "lets admins bypass",
			env: {
				GH_ENVIRONMENT: JSON.stringify({
					...protectedEnvironment,
					can_admins_bypass: true,
				}),
			},
			error: weak,
		},
		{
			name: "has no reviewers",
			env: {
				GH_ENVIRONMENT: JSON.stringify({
					...protectedEnvironment,
					protection_rules: [{ ...requiredReviewers, reviewers: [] }],
				}),
			},
			error: weak,
		},
		{
			name: "allows self-review",
			env: {
				GH_ENVIRONMENT: JSON.stringify({
					...protectedEnvironment,
					protection_rules: [
						{ ...requiredReviewers, prevent_self_review: false },
					],
				}),
			},
			error: weak,
		},
		{
			name: "deploys from branches other than main",
			env: {
				GH_BRANCHES: JSON.stringify({
					branch_policies: [
						{ type: "branch", name: "main" },
						{ type: "branch", name: "v*.*.x" },
					],
				}),
			},
			error:
				"::error::The npm-dist-tag environment must deploy from main only.",
		},
	])("rejects an environment that $name", ({ env, error }) => {
		const result = runStep("Check environment protection", {
			GH_ENVIRONMENT: JSON.stringify(protectedEnvironment),
			GH_BRANCHES: JSON.stringify({
				branch_policies: [{ type: "branch", name: "main" }],
			}),
			...env,
		});

		expect(result.status).not.toBe(0);
		expect(result.log).toContain(error);
	});

	it("gives the OIDC token only to the approved write job, one run at a time", () => {
		const [job, ...others] = Object.values(workflow.jobs).filter(
			(candidate) => candidate.permissions?.["id-token"] === "write",
		);

		expect(others).toEqual([]);
		expect(job?.permissions).toEqual({ "id-token": "write" });
		expect(job).toMatchObject({
			environment: "npm-dist-tag",
			needs: "validate",
			if: "inputs.dry_run == false",
			"timeout-minutes": expect.any(Number),
			concurrency: {
				group: "npm-dist-tag",
				"cancel-in-progress": false,
				queue: "max",
			},
		});
	});
});
