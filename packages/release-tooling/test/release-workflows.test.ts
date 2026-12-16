import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const workflowDirectory = resolve(
	import.meta.dirname,
	"../../../.github/workflows",
);
const writePermissionAction = resolve(
	import.meta.dirname,
	"../../../.github/actions/require-write-permission/action.yml",
);

const workflowValueSchema = z.union([
	z.string(),
	z.number(),
	z.boolean(),
	z.null(),
]);

const workflowCallSchema = z.union([
	z.null(),
	z.looseObject({
		secrets: z
			.record(z.string(), z.looseObject({ required: z.boolean() }))
			.optional(),
	}),
]);

const workflowStepSchema = z.looseObject({
	if: z.string().optional(),
	name: z.string().optional(),
	uses: z.string().optional(),
	run: z.string().optional(),
	with: z.record(z.string(), workflowValueSchema).optional(),
	env: z.record(z.string(), workflowValueSchema).optional(),
	"continue-on-error": z.union([z.boolean(), z.string()]).optional(),
});

const concurrencySchema = z.looseObject({
	group: z.string(),
	"cancel-in-progress": z.union([z.boolean(), z.string()]).optional(),
	queue: z.string().optional(),
});

const workflowJobSchema = z.looseObject({
	"continue-on-error": z.union([z.boolean(), z.string()]).optional(),
	concurrency: concurrencySchema.optional(),
	if: z.string().optional(),
	outputs: z.record(z.string(), workflowValueSchema).optional(),
	permissions: z.record(z.string(), z.string()).optional(),
	steps: z.array(workflowStepSchema),
	"timeout-minutes": z.number().positive().optional(),
});

const workflowSchema = z.looseObject({
	on: z
		.looseObject({
			workflow_call: workflowCallSchema.optional(),
		})
		.optional(),
	concurrency: concurrencySchema.optional(),
	jobs: z.record(z.string(), workflowJobSchema),
});

// Reads any workflow, including ones whose jobs call reusable workflows.
const commentWorkflowSchema = z.looseObject({
	on: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]),
	concurrency: z.union([z.string(), concurrencySchema]).optional(),
	jobs: z.record(
		z.string(),
		z.looseObject({
			"timeout-minutes": z.number().optional(),
			concurrency: z.union([z.string(), concurrencySchema]).optional(),
			permissions: z
				.union([z.string(), z.record(z.string(), z.string())])
				.optional(),
			steps: z.array(workflowStepSchema).optional(),
		}),
	),
});

const compositeActionSchema = z.looseObject({
	runs: z.looseObject({
		using: z.literal("composite"),
		steps: z.tuple([workflowStepSchema]),
	}),
});

// Events that a commenter or an issue author can trigger.
const commentEvents = [
	"issue_comment",
	"pull_request_review_comment",
	"pull_request_review",
	"issues",
];

type Workflow = z.infer<typeof workflowSchema>;
type WorkflowJob = z.infer<typeof workflowJobSchema>;
type WorkflowStep = z.infer<typeof workflowStepSchema>;

interface WorkflowFile {
	content: string;
	workflow: Workflow;
}

function readWorkflow(name: string): WorkflowFile {
	const content = readFileSync(resolve(workflowDirectory, name), "utf-8");
	return {
		content,
		workflow: workflowSchema.parse(parse(content)),
	};
}

function getJob(file: WorkflowFile, name: string): WorkflowJob {
	const job = file.workflow.jobs[name];
	if (!job) throw new Error("Missing workflow job: " + name);
	return job;
}

function getStep(job: WorkflowJob, name: string): WorkflowStep {
	const step = job.steps.find((candidate) => candidate.name === name);
	if (!step) throw new Error("Missing workflow step: " + name);
	return step;
}

function actionReferences(job: WorkflowJob): string[] {
	return job.steps.flatMap((step) => (step.uses ? [step.uses] : []));
}

function appTokenPermissions(step: WorkflowStep) {
	return Object.fromEntries(
		Object.entries(step.with ?? {}).filter(([key]) =>
			key.startsWith("permission-"),
		),
	);
}

const commandWorkflow = readWorkflow("release-notes-command.yml");
const ciWorkflow = readWorkflow("ci.yml");
const draftWorkflow = readWorkflow("release-notes-draft.yml");
const promoteWorkflow = readWorkflow("promote.yml");
const releaseWorkflow = readWorkflow("release.yml");
const autoChangesetWorkflow = readWorkflow("auto-changeset.yml");
const verifyChangesetsWorkflow = readWorkflow("verify-changesets.yml");
const backportWorkflow = readWorkflow("backport.yml");
const autoRetargetWorkflow = readWorkflow("auto-retarget.yml");
const claudeWorkflow = readWorkflow("claude.yml");

const writePermissionGate = "$/.github/actions/require-write-permission";
const writePermissionContent = readFileSync(writePermissionAction, "utf-8");
const [writePermissionStep] = compositeActionSchema.parse(
	parse(writePermissionContent),
).runs.steps;

const workflowFiles = readdirSync(workflowDirectory).map((name) => ({
	name,
	content: readFileSync(resolve(workflowDirectory, name), "utf-8"),
}));
const commentWorkflows = workflowFiles
	.map(({ name, content }) => ({
		name,
		workflow: commentWorkflowSchema.parse(parse(content)),
	}))
	.filter(({ workflow }) =>
		commentEvents.some((event) =>
			Array.isArray(workflow.on)
				? workflow.on.includes(event)
				: event in workflow.on,
		),
	);
const commentJobs = commentWorkflows.flatMap(({ name, workflow }) =>
	Object.entries(workflow.jobs).map(([id, job]) => ({
		id: `${name} ${id}`,
		job,
		workflowConcurrency: workflow.concurrency,
	})),
);

describe("release notes command security", () => {
	it("bounds every privileged release job", () => {
		for (const file of [
			commandWorkflow,
			draftWorkflow,
			promoteWorkflow,
			releaseWorkflow,
			autoChangesetWorkflow,
			backportWorkflow,
		]) {
			for (const job of Object.values(file.workflow.jobs)) {
				expect(job["timeout-minutes"]).toBeGreaterThan(0);
			}
		}
	});

	it("runs AI generation inside the read-only job", () => {
		const generate = getJob(commandWorkflow, "generate");
		const rewrite = getStep(generate, "Rewrite release notes with AI");

		expect(generate.permissions).toEqual({
			contents: "read",
			issues: "read",
			"pull-requests": "read",
		});
		expect(actionReferences(generate)).not.toContainEqual(
			expect.stringContaining("claude-code-action@"),
		);
		expect(actionReferences(generate)).not.toContainEqual(
			expect.stringContaining("create-github-app-token@"),
		);
		expect(generate.steps[0]?.uses).toBe(writePermissionGate);
		expect(rewrite.env).toHaveProperty("AI_GATEWAY_API_KEY");
		expect(rewrite.run).toContain("release-notes rewrite");
		expect(rewrite.run).not.toContain("--allowedTools");
	});

	it("acknowledges release-note commands without expanding generator permissions", () => {
		const acknowledge = getJob(commandWorkflow, "acknowledge");
		const token = getStep(acknowledge, "Generate scoped App token");
		const reaction = getStep(acknowledge, "Acknowledge command");
		const generate = getJob(commandWorkflow, "generate");

		expect(acknowledge.permissions).toEqual({
			issues: "write",
			"pull-requests": "write",
		});
		expect(acknowledge["continue-on-error"]).toBe(true);
		expect(acknowledge["timeout-minutes"]).toBe(1);
		expect(acknowledge.outputs).toEqual({
			reaction_id: "${{ steps.reaction.outputs.reaction_id }}",
			token_source: "${{ steps.reaction.outputs.token_source }}",
		});
		expect(appTokenPermissions(token)).toEqual({
			"permission-issues": "write",
			"permission-pull-requests": "write",
		});
		expect(reaction.env).toHaveProperty(
			"GH_TOKEN",
			expect.stringContaining("steps.app-token.outputs.token"),
		);
		expect(reaction["continue-on-error"]).toBe(true);
		expect(reaction.run).toContain("content='eyes'");
		expect(reaction.run).toContain("reaction_id=$REACTION_ID");
		expect(reaction.run).toContain("token_source=app");
		expect(reaction.run).toContain("token_source=github");
		expect(generate).not.toHaveProperty("needs");
	});

	it("isolates release-note commands from unrelated comment runs", () => {
		const concurrency = commandWorkflow.workflow.concurrency;

		expect(concurrency?.["cancel-in-progress"]).toBe(false);
		expect(concurrency?.group).toContain("github.event.issue.pull_request");
		expect(concurrency?.group).toContain("author_association");
		expect(concurrency?.group).toContain("/release-notes");
		expect(concurrency?.group).toContain("github.run_id");
	});

	it("creates a minimally scoped write token only in the comment job", () => {
		const publishComment = getJob(commandWorkflow, "publish-comment");
		const token = getStep(publishComment, "Generate scoped App token");

		expect(publishComment.permissions).toEqual({
			contents: "read",
			issues: "write",
			"pull-requests": "write",
		});
		expect(appTokenPermissions(token)).toEqual({
			"permission-contents": "read",
			"permission-issues": "write",
			"permission-pull-requests": "write",
		});
		expect(actionReferences(publishComment)).not.toContainEqual(
			expect.stringContaining("actions/checkout@"),
		);
		expect(actionReferences(publishComment)).not.toContainEqual(
			expect.stringContaining("actions/setup-node@"),
		);
	});

	it("marks the release PR ready after publishing its preview", () => {
		const ready = getStep(
			getJob(commandWorkflow, "publish-comment"),
			"Mark release PR ready",
		);
		const script = ready.run ?? "";

		expect(ready.env).toHaveProperty(
			"PR_NUMBER",
			expect.stringContaining("needs.generate.outputs.pr_number"),
		);
		expect(ready.env).toHaveProperty(
			"EXPECTED_HEAD_SHA",
			expect.stringContaining("needs.generate.outputs.head_sha"),
		);
		expect(ready.env).toHaveProperty(
			"EXPECTED_HEAD_REF",
			expect.stringContaining("needs.generate.outputs.head_ref"),
		);
		expect(ready.env).toHaveProperty(
			"EXPECTED_BASE_REF",
			expect.stringContaining("needs.generate.outputs.base_ref"),
		);
		expect(script).toContain('gh pr ready "$PR_NUMBER"');
		expect(script).toContain('gh pr ready "$PR_NUMBER" --undo');
		expect(script).toContain("if ! HEAD_BEFORE_READY=$(current_identity)");
		expect(script).toContain("if ! HEAD_AFTER_READY=$(current_identity)");
		expect(script).toContain(".head.repo.full_name");
		expect(script).toContain(".base.repo.full_name");
		expect(script).toContain("EXPECTED_HEAD_REF");
		expect(script).toContain("EXPECTED_BASE_REF");
		expect(script.indexOf("HEAD_BEFORE_READY")).toBeLessThan(
			script.indexOf('gh pr ready "$PR_NUMBER" --repo'),
		);
		expect(script.indexOf("HEAD_AFTER_READY")).toBeGreaterThan(
			script.indexOf('gh pr ready "$PR_NUMBER" --repo'),
		);
		expect(ready.if).toContain("needs.generate.outputs.merged != 'true'");
	});

	it("revalidates the full release identity before publishing", () => {
		const verify = getStep(
			getJob(commandWorkflow, "publish-comment"),
			"Verify release PR is unchanged",
		);

		for (const field of [
			"EXPECTED_HEAD_SHA",
			"EXPECTED_HEAD_REF",
			"EXPECTED_BASE_REF",
			"EXPECTED_MERGED",
		]) {
			expect(verify.env).toHaveProperty(field);
		}
		expect(verify.run).toContain(".head.repo.full_name");
		expect(verify.run).toContain(".base.repo.full_name");
		expect(verify.run).toContain("CURRENT_STATE");
		expect(verify.run).toContain("CURRENT_MERGED");
	});

	it("allows approved-note recovery on merged untagged release PRs", () => {
		const authorize = getStep(
			getJob(commandWorkflow, "generate"),
			"Authorize command and resolve PR",
		);
		const candidate = getStep(
			getJob(commandWorkflow, "generate"),
			"Resolve release candidate",
		);
		const render = getStep(
			getJob(commandWorkflow, "generate"),
			"Render and package final release notes",
		);

		expect(authorize.run).toContain('[ "$STATE" != "open" ]');
		expect(authorize.run).toContain('[ "$MERGED" != "true" ]');
		expect(candidate.run).toContain("v${VERSION}^{commit}");
		expect(candidate.run).toContain("already tagged");
		expect(candidate.run).toContain('origin "$HEAD_SHA"');
		expect(render.env).toHaveProperty(
			"MERGED",
			expect.stringContaining("steps.command.outputs.merged"),
		);
	});

	it("replaces command acknowledgement with the final status", () => {
		const finalize = getJob(commandWorkflow, "finalize-command");
		const token = getStep(finalize, "Generate scoped App token");
		const status = getStep(finalize, "Set command status");

		expect(finalize.permissions).toEqual({
			issues: "write",
			"pull-requests": "write",
		});
		expect(finalize).toHaveProperty("needs", [
			"acknowledge",
			"generate",
			"publish-comment",
		]);
		expect(finalize.if?.replace(/\s+/g, " ")).toBe(
			'!cancelled() && contains(fromJSON(\'["success", "failure"]\'), needs.generate.result)',
		);
		expect(appTokenPermissions(token)).toEqual({
			"permission-issues": "write",
			"permission-pull-requests": "write",
		});
		expect(status.env).toHaveProperty(
			"GH_TOKEN",
			expect.stringContaining("needs.acknowledge.outputs.token_source"),
		);
		expect(status.env).toHaveProperty(
			"REACTION_ID",
			expect.stringContaining("needs.acknowledge.outputs.reaction_id"),
		);
		expect(status["continue-on-error"]).toBe(true);
		expect(status.run).toContain("--method DELETE");
		expect(status.run).toContain('content="$CONTENT"');
		expect(status.run).toContain("CONTENT='+1'");
		expect(status.run).toContain("CONTENT='-1'");
		expect(status.run?.indexOf("--method DELETE")).toBeLessThan(
			status.run?.indexOf('content="$CONTENT"') ?? 0,
		);
	});

	it("returns release carriers to draft without pull_request_target", () => {
		const draft = getJob(draftWorkflow, "draft");
		const token = getStep(draft, "Generate scoped App token");
		const keepDraft = getStep(draft, "Keep release PR in draft");

		expect(draft.permissions).toEqual({ "pull-requests": "write" });
		expect(appTokenPermissions(token)).toEqual({
			"permission-pull-requests": "write",
		});
		expect(token["continue-on-error"]).toBe(true);
		expect(actionReferences(draft)).not.toContainEqual(
			expect.stringContaining("actions/checkout@"),
		);
		expect(keepDraft.env).toHaveProperty(
			"GH_TOKEN",
			expect.stringContaining("steps.app-token.outputs.token"),
		);
		expect(draftWorkflow.workflow.concurrency?.["cancel-in-progress"]).toBe(
			true,
		);
		expect(draftWorkflow.content).not.toContain("pull_request_target");
		expect(draftWorkflow.content).toContain("ready_for_review");
		expect(draftWorkflow.content).toContain("edited");
		expect(draftWorkflow.content).toContain(
			"github.event.changes.base.ref.from == 'main'",
		);
		expect(draftWorkflow.content).not.toContain(
			"github.event.changes.base.from.ref",
		);
		expect(draftWorkflow.content).toContain("better-release[bot]");
		expect(keepDraft.run).toContain('gh pr ready "$PR_NUMBER" --undo');
	});

	it("executes trusted default-branch code and uses artifacts between jobs", () => {
		const generate = getJob(commandWorkflow, "generate");
		const checkout = generate.steps.find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);

		expect(checkout?.with?.ref).toContain("github.sha");
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		expect(actionReferences(generate)).toContainEqual(
			expect.stringContaining("actions/upload-artifact@"),
		);
		expect(
			actionReferences(getJob(commandWorkflow, "publish-comment")),
		).toContainEqual(expect.stringContaining("actions/download-artifact@"));
	});

	it("fetches a missing immutable PR head without checking it out", () => {
		const generate = getJob(commandWorkflow, "generate");
		const verifyHead = getStep(generate, "Verify release PR head");
		const resolveCandidate = getStep(generate, "Resolve release candidate");

		expect(verifyHead.run).toContain(
			"repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}",
		);
		expect(verifyHead.run).toContain(
			"Could not read the current release PR head",
		);
		expect(verifyHead.run).toContain(
			'[[ ! "$CURRENT_HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]',
		);
		expect(verifyHead.run).toContain(
			'[ "$CURRENT_HEAD_SHA" != "$EXPECTED_HEAD_SHA" ]',
		);
		expect(resolveCandidate.run).toContain(
			'git cat-file -e "${HEAD_SHA}^{commit}"',
		);
		expect(resolveCandidate.run).toContain(
			'git fetch --no-tags --no-write-fetch-head origin "$HEAD_SHA"',
		);
		expect(resolveCandidate.run).not.toContain("refs/pull/");
		expect(resolveCandidate.run).not.toMatch(/git (checkout|reset|switch)/);
	});

	it("paginates comments before locating the trusted preview", () => {
		const publishComment = getJob(commandWorkflow, "publish-comment");
		const publish = getStep(
			publishComment,
			"Create or update release notes comment",
		);

		expect(publish.run).toContain("comments?per_page=100");
		expect(publish.run).toContain("gh api --paginate");
	});

	it("pins every third-party action to an immutable commit", () => {
		for (const file of [
			commandWorkflow,
			draftWorkflow,
			promoteWorkflow,
			releaseWorkflow,
			autoChangesetWorkflow,
			verifyChangesetsWorkflow,
			autoRetargetWorkflow,
		]) {
			for (const job of Object.values(file.workflow.jobs)) {
				for (const reference of actionReferences(job)) {
					if (reference.startsWith("$/")) continue;
					expect(reference).toMatch(/^[^@]+@[a-f0-9]{40}$/);
				}
			}
		}
	});

	it("accepts Version PRs and next-to-main promotion PRs", () => {
		const authorize = getStep(
			getJob(commandWorkflow, "generate"),
			"Authorize command and resolve PR",
		);
		const resolveApproved = getStep(
			getJob(releaseWorkflow, "release"),
			"Resolve approved release notes",
		);

		expect(authorize.run).toContain('[[ "$HEAD_REF" == changeset-release/* ]]');
		expect(authorize.run).toContain(
			'[ "$HEAD_REF" = "next" ] && [ "$BASE_REF" = "main" ]',
		);
		expect(resolveApproved.run).toContain(
			'.head.ref == "next" and .base.ref == "main"',
		);
	});

	it("selects release channels by branch", () => {
		const releaseChannel = getStep(
			getJob(releaseWorkflow, "release"),
			"Resolve release channel",
		);
		const publish = getStep(
			getJob(releaseWorkflow, "release"),
			"Create Release Pull Request or Publish",
		);
		expect(releaseChannel.run).toContain(
			[
				'if [[ "$REF" == "main" ]]; then',
				'  echo "publish_command=pnpm ci:release --tag latest" >> "$GITHUB_OUTPUT"',
				'  echo "github_latest=true" >> "$GITHUB_OUTPUT"',
			].join("\n"),
		);
		expect(releaseChannel.run).toContain(
			[
				'elif [[ "$REF" =~ ^v([0-9]+)\\.([0-9]+)\\.x$ ]]; then',
				'  TAG="release-${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"',
				'  echo "publish_command=pnpm ci:release --tag $TAG" >> "$GITHUB_OUTPUT"',
				'  echo "github_latest=false" >> "$GITHUB_OUTPUT"',
			].join("\n"),
		);
		expect(releaseChannel.run).toContain(
			[
				'elif [ "$REF" = "next" ]; then',
				'  echo "publish_command=pnpm ci:release" >> "$GITHUB_OUTPUT"',
				'  echo "github_latest=false" >> "$GITHUB_OUTPUT"',
			].join("\n"),
		);
		expect(publish.with).toHaveProperty(
			"publish",
			expect.stringContaining("release-channel.outputs.publish_command"),
		);
		expect(publish.env).not.toHaveProperty("NPM_CONFIG_TAG");
	});

	it("uses versioned maintenance branches", () => {
		const authorize = getStep(
			getJob(commandWorkflow, "generate"),
			"Authorize command and resolve PR",
		);
		const prDetails = getStep(
			getJob(autoChangesetWorkflow, "apply"),
			"Get PR details",
		);

		expect(releaseWorkflow.content).toContain("'v*.*.x'");
		expect(releaseWorkflow.content).not.toContain("release/**");
		expect(authorize.run).toContain("^v[0-9]+\\.[0-9]+\\.x$");
		expect(prDetails.run).toContain('"$HEAD_REF" == v*.*.x');
		expect(verifyChangesetsWorkflow.content).toContain("'v*.*.x'");
		expect(verifyChangesetsWorkflow.content).not.toContain("release/**");
	});

	it("falls back to deterministic notes when AI rewriting fails", () => {
		const generate = getJob(commandWorkflow, "generate");
		const rewrite = getStep(generate, "Rewrite release notes with AI");
		const render = getStep(generate, "Render and package final release notes");

		expect(rewrite["continue-on-error"]).toBe(true);
		expect(render.env).toHaveProperty("RAW_PATH");
		expect(render.run).toContain('SOURCE="raw"');
		expect(render.run).toContain('cp "$RAW_PATH" "$NOTES_PATH"');
	});

	it("passes partial fallbacks only with AI-rewritten notes", () => {
		const render = getStep(
			getJob(commandWorkflow, "generate"),
			"Render and package final release notes",
		);

		expect(render.env).toHaveProperty(
			"FALLBACKS",
			expect.stringContaining("steps.rewrites.outputs.fallbacks"),
		);
		expect(render.run).toContain(
			[
				'if [ "$SOURCE" = "ai" ]; then',
				'  FALLBACK_ARGS+=(--fallbacks "$FALLBACKS")',
				"fi",
			].join("\n"),
		);
		expect(render.run).toContain('"${FALLBACK_ARGS[@]}"');
	});
});

describe("release publication security", () => {
	it("requires the release App key from reusable release callers", () => {
		expect(releaseWorkflow.workflow.on?.workflow_call).toMatchObject({
			secrets: {
				RELEASE_APP_PRIVATE_KEY: {
					required: true,
				},
			},
		});
	});

	it("exposes release policy workflows to pinned maintenance callers", () => {
		for (const file of [
			releaseWorkflow,
			draftWorkflow,
			verifyChangesetsWorkflow,
		]) {
			expect(file.workflow.on?.workflow_call).not.toBeUndefined();
		}
	});

	it("loads release tooling from the called workflow revision", () => {
		const release = getJob(releaseWorkflow, "release");
		const checkout = getStep(release, "Checkout shared release tooling");
		const resolve = getStep(release, "Resolve release tooling");
		const detect = getStep(release, "Detect release commit");

		expect(checkout.if).toContain("inputs.use_shared_tooling");
		expect(checkout.with).toMatchObject({
			repository: "${{ job.workflow_repository }}",
			ref: "${{ job.workflow_sha }}",
			path: ".release-tooling",
			"persist-credentials": false,
		});
		expect(resolve.run).toContain(".git/info/exclude");
		expect(resolve.run).toContain("RELEASE_NOTES_COMMAND");
		expect(detect.run).toContain('node "$RELEASE_NOTES_COMMAND" candidate');
	});

	it("rejects stale release merge groups before publication", () => {
		const mergeGuard = getStep(
			getJob(ciWorkflow, "lint"),
			"Reject stale release merge groups",
		);

		expect(mergeGuard.if).toContain("merge_group");
		expect(mergeGuard.env).toHaveProperty(
			"BASE_SHA",
			expect.stringContaining("merge_group.base_sha"),
		);
		expect(mergeGuard.run).toContain("BASE_VERSION");
		expect(mergeGuard.run).toContain("check-changesets --branch");
	});

	it("resolves approved notes before invoking the publisher", () => {
		const release = getJob(releaseWorkflow, "release");
		const stepNames = release.steps.map((step) => step.name);
		const approvalIndex = stepNames.indexOf("Resolve approved release notes");
		const publishIndex = stepNames.indexOf(
			"Create Release Pull Request or Publish",
		);

		expect(approvalIndex).toBeGreaterThan(-1);
		expect(publishIndex).toBeGreaterThan(approvalIndex);
		expect(release.steps[approvalIndex]?.run).toContain(
			'node "$RELEASE_NOTES_COMMENT_COMMAND" extract',
		);
	});

	it("paginates approved-note comments", () => {
		const resolveApproved = getStep(
			getJob(releaseWorkflow, "release"),
			"Resolve approved release notes",
		);

		expect(resolveApproved.run).toContain("comments?per_page=100");
		expect(resolveApproved.run).toContain("gh api --paginate");
		expect(resolveApproved.env).toHaveProperty(
			"VERSION_COMMIT",
			expect.stringContaining("release-candidate.outputs.version_commit"),
		);
		expect(resolveApproved.run).toContain("commits/${COMMIT_SHA}/pulls");
	});

	it("detects untagged version commits across retry pushes", () => {
		const detect = getStep(
			getJob(releaseWorkflow, "release"),
			"Detect release commit",
		);

		expect(detect.run).toContain('node "$RELEASE_NOTES_COMMAND" candidate');
		expect(detect.run).toContain('--branch "$GITHUB_SHA"');
		expect(detect.run).not.toContain("github.event.before");
	});

	it("creates GitHub releases after Changesets completes publish mode", () => {
		const release = getJob(releaseWorkflow, "release");
		const createRelease = getStep(release, "Create GitHub Release");
		const resolveApproved = getStep(release, "Resolve approved release notes");
		const resolveApprovedScript = resolveApproved.run ?? "";

		expect(createRelease).toHaveProperty(
			"if",
			expect.stringMatching(
				/release-candidate\.outputs\.release == 'true'.*changesets\.outputs\.hasChangesets == 'false'/,
			),
		);
		expect(createRelease.run).not.toContain("pnpm view");
		expect(createRelease.run).not.toContain("git/refs");
		expect(resolveApprovedScript).toContain(".merge_commit_sha");
		expect(resolveApprovedScript).toContain(
			'[ "$GITHUB_SHA" != "$RELEASE_COMMIT" ]',
		);
		expect(resolveApprovedScript).toContain("original failed Release workflow");
		expect(resolveApprovedScript).toContain("/release-notes");
		expect(resolveApprovedScript).toContain("on merged PR");
		expect(resolveApprovedScript.indexOf('if [ -z "$COMMENT" ]')).toBeLessThan(
			resolveApprovedScript.indexOf(
				'if [ "$GITHUB_SHA" != "$RELEASE_COMMIT" ]',
			),
		);
		expect(createRelease.env).toHaveProperty(
			"RELEASE_COMMIT",
			expect.stringContaining("approved-notes.outputs.release_commit"),
		);
		expect(createRelease.env).toHaveProperty(
			"GITHUB_LATEST",
			expect.stringContaining("release-channel.outputs.github_latest"),
		);
		expect(createRelease.run).toContain('gh release create "$TAG"');
		expect(createRelease.run).toContain('--target "$RELEASE_COMMIT"');
		expect(createRelease.run).toContain('--latest="$GITHUB_LATEST"');
		expect(createRelease.run).not.toContain('COMMIT_SHA="${GITHUB_SHA}"');
	});

	it("fails release commits that contain unapproved changesets", () => {
		const release = getJob(releaseWorkflow, "release");
		const guard = getStep(
			release,
			"Reject release commits with pending changesets",
		);
		const guardIndex = release.steps.indexOf(guard);
		const publishIndex = release.steps.indexOf(
			getStep(release, "Create Release Pull Request or Publish"),
		);

		expect(guardIndex).toBeLessThan(publishIndex);
		expect(guard).toHaveProperty(
			"if",
			expect.stringContaining("release-candidate.outputs.release == 'true'"),
		);
		expect(guard.run).toContain('"$RELEASE_NOTES_COMMAND" check-changesets');
		expect(guard.run).toContain("GITHUB_STEP_SUMMARY");
		expect(guard.run).toContain("Revert this release merge");
		expect(guard.run).toContain("exit 1");
	});

	it("creates and updates Version PRs as drafts with usage guidance", () => {
		const release = getJob(releaseWorkflow, "release");
		const changesets = getStep(
			release,
			"Create Release Pull Request or Publish",
		);
		const rename = getStep(release, "Rename release PR with version");
		const promote = getStep(
			getJob(promoteWorkflow, "promote"),
			"Create promote PR",
		);

		expect(changesets.with).toHaveProperty("prDraft", "always");
		expect(rename.run).toContain("<!-- release-notes-draft -->");
		expect(rename.run).toContain("Do not manually mark it ready");
		expect(promote.run).toContain("--draft");
		expect(promote.run).toContain("Do not manually mark it ready");
	});

	it("publishes only through the scoped release App", () => {
		const release = getJob(releaseWorkflow, "release");
		const token = getStep(release, "Generate App Token");
		const approvedNotes = getStep(release, "Resolve approved release notes");

		expect(release.permissions).toEqual({
			contents: "read",
			"id-token": "write",
		});
		expect(token.if).toBeUndefined();
		expect(appTokenPermissions(token)).toEqual({
			"permission-contents": "write",
			"permission-pull-requests": "write",
		});
		expect(releaseWorkflow.content).not.toContain(
			"steps.app-token.outputs.token || secrets.GITHUB_TOKEN",
		);
		expect(approvedNotes.run).toContain("performed_via_github_app.id");
		expect(approvedNotes.run).not.toContain("github-actions[bot]");
	});

	it("scopes the promotion App token to its required permissions", () => {
		const token = getStep(
			getJob(promoteWorkflow, "promote"),
			"Generate App Token",
		);

		expect(appTokenPermissions(token)).toEqual({
			"permission-contents": "write",
			"permission-pull-requests": "write",
		});
	});

	it("keeps AI preview generation out of the privileged release workflow", () => {
		const release = getJob(releaseWorkflow, "release");

		expect(actionReferences(release)).not.toContainEqual(
			expect.stringContaining("claude-code-action@"),
		);
		expect(releaseWorkflow.content).not.toContain("AI_GATEWAY_API_KEY");
		expect(releaseWorkflow.workflow.jobs).not.toHaveProperty("preview-notes");
	});
});

describe("changeset workflows", () => {
	it("loads changeset tooling from the called workflow revision", () => {
		const verify = getJob(verifyChangesetsWorkflow, "verify");

		expect(getStep(verify, "Checkout release tooling").with).toMatchObject({
			repository: "${{ job.workflow_repository }}",
			ref: "${{ job.workflow_sha }}",
			path: ".release-tooling",
			"persist-credentials": false,
		});
		expect(getStep(verify, "Verify changesets").run).toBe(
			"node .release-tooling/packages/release-tooling/src/commands/verify-changesets.ts",
		);
	});

	it("matches the skip label as a whole label name", () => {
		const verify = getJob(verifyChangesetsWorkflow, "verify");

		expect(getStep(verify, "Verify changesets").env?.SKIP_CHANGESET).toBe(
			"${{ contains(github.event.pull_request.labels.*.name, 'skip-changeset') }}",
		);
	});

	it("creates the release App token only after detect decides to retarget", () => {
		const detect = getJob(autoRetargetWorkflow, "detect");
		const retarget = getJob(autoRetargetWorkflow, "retarget");

		expect(detect.permissions).toEqual({
			contents: "read",
			"pull-requests": "read",
		});
		expect(JSON.stringify(detect)).not.toContain("secrets.");
		expect(actionReferences(detect)).not.toContainEqual(
			expect.stringContaining("create-github-app-token@"),
		);
		expect(retarget.needs).toBe("detect");
		expect(retarget.if).toBe(
			"needs.detect.outputs.bump == 'minor' || needs.detect.outputs.bump == 'major'",
		);
		expect(retarget.permissions).toEqual({});
		expect(actionReferences(retarget)).toEqual([
			expect.stringContaining("create-github-app-token@"),
		]);
		expect(
			appTokenPermissions(getStep(retarget, "Generate App Token")),
		).toEqual({
			"permission-contents": "read",
			"permission-pull-requests": "write",
		});
	});
});

describe("backport workflow", () => {
	it("retains narrowly scoped credentials for the backport push", () => {
		const backport = getJob(backportWorkflow, "backport");
		const token = getStep(backport, "Generate App Token");
		const checkout = backport.steps.find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);

		expect(backport.permissions).toEqual({
			"pull-requests": "read",
		});
		expect(appTokenPermissions(token)).toEqual({
			"permission-contents": "write",
			"permission-pull-requests": "write",
		});
		expect(checkout?.with?.["persist-credentials"]).toBe(true);
	});

	it("fails when the action reports an unsuccessful target", () => {
		const backport = getJob(backportWorkflow, "backport");
		const verify = getStep(backport, "Verify backport result");

		expect(verify.if).toBe("steps.backport.outputs.was_successful == 'false'");
		expect(verify.run).toContain("exit 1");
	});
});

describe("release tooling package boundary", () => {
	it("runs release scripts through the private workspace package", () => {
		for (const file of [
			commandWorkflow,
			releaseWorkflow,
			autoChangesetWorkflow,
		]) {
			expect(file.content).not.toContain(".github/scripts/");
		}

		expect(commandWorkflow.content).not.toContain("rewrite.prompt.md");
		expect(commandWorkflow.content).not.toContain("rewrite_schema");
		expect(
			getStep(getJob(autoChangesetWorkflow, "changeset"), "Analyze PR").run,
		).toContain("@better-auth/release-tooling auto-changeset");
		expect(autoChangesetWorkflow.content).not.toContain("claude-code-action@");
	});

	it("executes auto-changeset tooling from the trusted default branch", () => {
		const changeset = getJob(autoChangesetWorkflow, "changeset");
		const checkout = changeset.steps.find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);

		expect(checkout?.with?.ref).toContain("github.sha");
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		expect(getStep(changeset, "Install release tooling").run).toContain(
			"pnpm install --frozen-lockfile --filter @better-auth/release-tooling",
		);
	});

	it("limits auto-changeset tokens to each job's permissions", () => {
		const changeset = getJob(autoChangesetWorkflow, "changeset");
		const apply = getJob(autoChangesetWorkflow, "apply");
		const generateToken = getStep(changeset, "Generate App Token");
		const applyToken = getStep(apply, "Generate App Token");

		// Writes go through the App token. The job token only runs the gates.
		expect(changeset.permissions).toEqual({
			contents: "read",
		});
		expect(apply.permissions).toEqual({
			contents: "read",
		});

		expect(appTokenPermissions(generateToken)).toEqual({
			"permission-contents": "read",
			"permission-issues": "write",
			"permission-pull-requests": "read",
		});
		expect(appTokenPermissions(applyToken)).toEqual({
			"permission-contents": "write",
			"permission-issues": "write",
			"permission-pull-requests": "read",
		});
	});

	it("posts changeset comments through the issues REST API", () => {
		const job = getJob(autoChangesetWorkflow, "changeset");
		for (const name of ["Post skip explanation", "Post changeset comment"]) {
			const step = getStep(job, name);
			expect(step.run).toContain("issues/${PR_NUMBER}/comments");
			expect(step.run).not.toContain("gh pr comment");
		}
	});
});

// Serves `gh api` responses from files named "<METHOD> <path with _ for />"
// and records every non-GET call, so workflow steps run without GitHub.
const fakeGh = `#!/usr/bin/env bash
method="" query="" path="" body=""
while [ $# -gt 0 ]; do
  case "$1" in
    api|--paginate|--silent) shift ;;
    -X|--method) method=$2; shift 2 ;;
    --jq) query=$2; shift 2 ;;
    -f|-F) body=1; shift 2 ;;
    --input) body=1; [ "$2" = - ] && cat > /dev/null; shift 2 ;;
    *) path=$1; shift ;;
  esac
done
[ -n "$method" ] || { [ -n "$body" ] && method=POST || method=GET; }
route="$FIXTURES/$method \${path//\\//_}"
[ "$method" = GET ] || echo "$method $path" >> "$FIXTURES/writes"
if [ ! -f "$route" ]; then
  [ "$method" = GET ] && { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
  echo '{}'
  exit 0
fi
if [ -n "$query" ]; then jq -rc "$query" "$route"; else cat "$route"; fi
`;

const fakeBin = mkdtempSync(join(tmpdir(), "fake-gh-"));
writeFileSync(join(fakeBin, "gh"), fakeGh, { mode: 0o755 });
afterAll(() => {
	rmSync(fakeBin, {
		recursive: true,
		force: true,
	});
});

function runStep(
	step: WorkflowStep,
	env: Record<string, string>,
	routes: Record<string, string>,
) {
	const fixtures = mkdtempSync(join(tmpdir(), "gh-fixtures-"));
	for (const [route, body] of Object.entries(routes)) {
		writeFileSync(join(fixtures, route.replaceAll("/", "_")), body);
	}
	const outputFile = join(fixtures, "github-output");
	writeFileSync(outputFile, "");
	// GitHub runs `run:` with `bash -e` when no shell is set.
	const result = spawnSync("bash", ["-e", "-c", step.run ?? ""], {
		encoding: "utf-8",
		env: {
			PATH: `${fakeBin}:${process.env.PATH}`,
			GITHUB_REPOSITORY: "o/r",
			GITHUB_OUTPUT: outputFile,
			FIXTURES: fixtures,
			...env,
		},
	});
	const writesFile = join(fixtures, "writes");
	const writes = existsSync(writesFile)
		? readFileSync(writesFile, "utf-8").trim().split("\n")
		: [];
	const outputs = readFileSync(outputFile, "utf-8");
	rmSync(fixtures, {
		recursive: true,
		force: true,
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		outputs,
		writes,
	};
}

function permissionRoutes(permissions: Record<string, string>) {
	return Object.fromEntries(
		Object.entries(permissions).map(([user, permission]) => [
			`GET repos/o/r/collaborators/${user}/permission`,
			JSON.stringify({ permission }),
		]),
	);
}

function mintsAppToken(step: WorkflowStep) {
	return step.uses?.startsWith("actions/create-github-app-token@") ?? false;
}

function canWrite({ job }: (typeof commentJobs)[number]) {
	if (job.steps?.some(mintsAppToken)) return true;
	if (typeof job.permissions === "string") {
		return job.permissions === "write-all";
	}
	return Object.values(job.permissions ?? {}).includes("write");
}

// These let a step run after an earlier step failed.
const statusFunction = /\b(always|failure|cancelled)\(/;

function requireWritePermission(
	users: string,
	permissions: Record<string, string>,
) {
	return runStep(
		writePermissionStep,
		{
			USERS: users,
		},
		permissionRoutes(permissions),
	);
}

function labeledEvent(id: number, label: string, login: string | null) {
	return {
		id,
		event: "labeled",
		label: { name: label },
		actor: login === null ? null : { login },
	};
}

function resolveBackportLabels(labels: string[], eventPages: unknown[][]) {
	return runStep(
		getStep(getJob(backportWorkflow, "backport"), "Resolve backport labels"),
		{
			PR_NUMBER: "7",
		},
		{
			"GET repos/o/r/issues/7/labels?per_page=100": JSON.stringify(
				labels.map((name) => ({ name })),
			),
			"GET repos/o/r/issues/7/events": eventPages
				.map((page) => JSON.stringify(page))
				.join("\n"),
		},
	);
}

describe("comment command authorization", () => {
	it("checks write permission before every App token a comment can mint", () => {
		const minting = commentJobs.filter(({ job }) =>
			job.steps?.some(mintsAppToken),
		);

		expect(minting.length).toBeGreaterThan(0);
		for (const { id, job } of minting) {
			const steps = job.steps ?? [];
			const gate = steps.findIndex((step) => step.uses === writePermissionGate);

			expect(gate, id).toBeGreaterThanOrEqual(0);
			expect(gate, id).toBeLessThan(steps.findIndex(mintsAppToken));
		}
	});

	it("never skips or softens the write permission step", () => {
		const gates = commentJobs.flatMap(({ id, job }) =>
			(job.steps ?? [])
				.filter((step) => step.uses === writePermissionGate)
				.map((step) => ({
					id,
					step,
				})),
		);

		expect(gates.length).toBeGreaterThan(0);
		for (const { id, step } of gates) {
			expect(step.if, id).toBeUndefined();
			expect(step["continue-on-error"], id).toBeUndefined();
		}
	});

	it("mints App tokens only after every earlier check passed", () => {
		const minting = commentJobs.filter(({ job }) =>
			job.steps?.some(mintsAppToken),
		);

		expect(minting.length).toBeGreaterThan(0);
		for (const { id, job } of minting) {
			const steps = job.steps ?? [];
			const checks = steps
				.slice(0, steps.findLastIndex(mintsAppToken))
				.filter((step) => !mintsAppToken(step));

			for (const step of checks) {
				expect(step.if, id).toBeUndefined();
				expect(step["continue-on-error"], id).toBeUndefined();
			}
			for (const step of steps.filter(mintsAppToken)) {
				expect(step.if ?? "", id).not.toMatch(statusFunction);
			}
		}
	});

	it("queues every comment job that can write", () => {
		const writing = commentJobs.filter(canWrite);

		expect(writing.map(({ id }) => id)).toContain("claude.yml claude");
		for (const { id, job, workflowConcurrency } of writing) {
			expect(job.concurrency ?? workflowConcurrency, id).toMatchObject({
				"cancel-in-progress": false,
				queue: "max",
			});
		}
	});

	it("runs /changeset and /backport only as standalone commands", () => {
		const commands = [
			{
				job: getJob(autoChangesetWorkflow, "changeset"),
				command: "/changeset",
			},
			{
				job: getJob(backportWorkflow, "backport"),
				command: "/backport",
			},
		];

		for (const { job, command } of commands) {
			const check = getStep(job, "Require the exact command");
			const run = (body: string) =>
				runStep(
					check,
					{
						EVENT_NAME: "issue_comment",
						COMMENT_BODY: body,
					},
					{},
				);

			expect(job.steps.indexOf(check)).toBeLessThan(
				job.steps.findIndex(mintsAppToken),
			);
			for (const body of [command, `${command}  `, `${command}\r\n`]) {
				expect(run(body).status, body).toBe(0);
			}
			for (const body of [
				`${command}s`,
				`${command} now`,
				`${command}\nmore`,
				`please ${command}`,
			]) {
				const result = run(body);

				expect(result.status, body).not.toBe(0);
				expect(result.stdout, body).toContain(
					`::error::The supported command is ${command}`,
				);
			}
		}
	});

	it("skips the command check when a merge starts the backport", () => {
		const check = getStep(
			getJob(backportWorkflow, "backport"),
			"Require the exact command",
		);
		const result = runStep(
			check,
			{
				EVENT_NAME: "pull_request_target",
				COMMENT_BODY: "",
			},
			{},
		);

		expect(result.status).toBe(0);
	});

	it("reads collaborator permissions only in the shared action", () => {
		const permissionEndpoint = /collaborators\/[^\n]*\/permission/;

		expect(writePermissionContent).toMatch(permissionEndpoint);
		for (const { name, content } of workflowFiles) {
			expect(content, name).not.toMatch(permissionEndpoint);
		}
	});

	it("requires write or admin from every listed user", () => {
		const read = requireWritePermission("alice", { alice: "read" });
		const none = requireWritePermission("alice", { alice: "none" });
		const missing = requireWritePermission("alice", {});
		const mixed = requireWritePermission("alice bob", {
			alice: "write",
			bob: "read",
		});

		expect(requireWritePermission("alice", { alice: "admin" }).status).toBe(0);
		expect(requireWritePermission("alice", { alice: "write" }).status).toBe(0);
		expect(
			requireWritePermission(" alice\n bob alice ", {
				alice: "write",
				bob: "admin",
			}).status,
		).toBe(0);
		expect(read.status).not.toBe(0);
		expect(read.stdout).toContain(
			"::error::alice has read permission, write is required",
		);
		expect(none.status).not.toBe(0);
		expect(none.stdout).toContain(
			"::error::alice has none permission, write is required",
		);
		expect(missing.status).not.toBe(0);
		expect(missing.stdout).toContain(
			"::error::Could not read the permission of alice",
		);
		expect(mixed.status).not.toBe(0);
		expect(mixed.stdout).toContain(
			"::error::bob has read permission, write is required",
		);
	});

	it("fails when no user is given", () => {
		for (const users of ["", " \n "]) {
			const result = requireWritePermission(users, {});

			expect(result.status).not.toBe(0);
			expect(result.stdout).toContain("::error::No user to check");
		}
	});

	it("rejects an invalid login before calling the API", () => {
		for (const login of ["a/b", "*", "-alice", "alice%2Fbob"]) {
			const result = requireWritePermission(login, { [login]: "admin" });

			expect(result.status, login).not.toBe(0);
			expect(result.stdout, login).toContain(
				`::error::${login} is not a valid GitHub login`,
			);
		}
	});

	it("asks the API about bot logins", () => {
		const result = requireWritePermission("better-release[bot]", {
			"better-release[bot]": "none",
		});

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain(
			"::error::better-release[bot] has none permission, write is required",
		);
	});

	it("checks the sender and every backport label applier", () => {
		const apply = getJob(autoChangesetWorkflow, "apply");
		const changesetGate = getStep(
			getJob(autoChangesetWorkflow, "changeset"),
			"Require write permission",
		);
		const applyGate = getStep(apply, "Require write permission");
		const backportGate = getStep(
			getJob(backportWorkflow, "backport"),
			"Require write permission",
		);

		expect(autoChangesetWorkflow.content).not.toContain(
			"|| secrets.GITHUB_TOKEN",
		);
		expect(backportWorkflow.content).not.toContain("|| secrets.GITHUB_TOKEN");
		expect(apply.if).toContain(
			"github.event.comment.user.login == 'better-release[bot]'",
		);
		expect(apply.if).not.toContain("github-actions[bot]");
		// On an edit, the sender is whoever ticked the checkbox.
		expect(changesetGate.with?.users).toBe("${{ github.event.sender.login }}");
		expect(applyGate.with?.users).toBe("${{ github.event.sender.login }}");
		// Merge-queue merges are sent by a bot without write permission.
		expect(backportGate.with?.users).toContain(
			"github.event_name == 'issue_comment' && github.event.sender.login",
		);
		expect(backportGate.with?.users).toContain("steps.labels.outputs.appliers");
	});

	it("resolves the last applier of each backport label", () => {
		const maintainerLast = resolveBackportLabels(
			["backport v1.5.x"],
			[
				[labeledEvent(3, "backport v1.5.x", "maintainer")],
				[labeledEvent(1, "backport v1.5.x", "triager")],
			],
		);
		const triagerLast = resolveBackportLabels(
			["backport v1.5.x"],
			[
				[labeledEvent(1, "backport v1.5.x", "maintainer")],
				[labeledEvent(3, "backport v1.5.x", "triager")],
			],
		);

		expect(maintainerLast.status).toBe(0);
		expect(maintainerLast.outputs).toContain("appliers=maintainer\n");
		expect(triagerLast.status).toBe(0);
		expect(triagerLast.outputs).toContain("appliers=triager\n");
	});

	it("fails when a backport label has no known applier", () => {
		const missingEvent = resolveBackportLabels(["backport v1.5.x"], [[]]);
		const deletedUser = resolveBackportLabels(
			["backport v1.5.x"],
			[[labeledEvent(1, "backport v1.5.x", null)]],
		);

		expect(missingEvent.status).not.toBe(0);
		expect(missingEvent.stderr).toContain(
			"no labeled event for backport v1.5.x",
		);
		expect(deletedUser.status).not.toBe(0);
		expect(deletedUser.stderr).toContain(
			"no labeled event for backport v1.5.x",
		);
	});

	it("ignores labels other than backport labels", () => {
		const result = resolveBackportLabels(
			["backport v1.5.x", "bug"],
			[
				[
					labeledEvent(1, "backport v1.5.x", "maintainer"),
					labeledEvent(2, "bug", "triager"),
				],
			],
		);

		expect(result.status).toBe(0);
		expect(result.outputs).toContain("appliers=maintainer\n");
	});

	it("backports only the labels it verified", () => {
		const job = getJob(backportWorkflow, "backport");
		const action = job.steps.find((step) =>
			step.uses?.startsWith("korthout/backport-action@"),
		);
		const result = resolveBackportLabels(
			["backport v1.5.x", "backport v1.6.x", "backport-auto-merge", "bug"],
			[
				[
					labeledEvent(1, "backport v1.5.x", "maintainer"),
					labeledEvent(2, "backport v1.6.x", "release-lead"),
					labeledEvent(3, "backport-auto-merge", "auto-merger"),
				],
			],
		);

		expect(result.status).toBe(0);
		expect(result.outputs).toContain(
			"appliers=auto-merger maintainer release-lead\n",
		);
		expect(result.outputs).toContain("target_branches=v1.5.x v1.6.x\n");
		expect(result.outputs).toContain("auto_merge=true\n");
		expect(action?.with).toMatchObject({
			label_pattern: "",
			target_branches: "${{ steps.labels.outputs.target_branches }}",
			auto_merge_enabled: "${{ steps.labels.outputs.auto_merge }}",
		});
	});

	it("queues every comment job that has a concurrency group", () => {
		const grouped = commentJobs.filter(({ job }) => job.concurrency);

		expect(grouped.length).toBeGreaterThan(0);
		for (const { id, job } of grouped) {
			// One queue per workflow and pull request.
			expect(job.concurrency, id).toMatchObject({
				group: expect.stringMatching(
					/github\.workflow.*github\.event\.issue\.number/,
				),
				"cancel-in-progress": false,
				queue: "max",
			});
		}
	});

	it("keeps comment command concurrency on the jobs that run", () => {
		const changeset = getJob(autoChangesetWorkflow, "changeset").concurrency;
		const apply = getJob(autoChangesetWorkflow, "apply").concurrency;

		expect(autoChangesetWorkflow.workflow.concurrency).toBeUndefined();
		expect(backportWorkflow.workflow.concurrency).toBeUndefined();
		expect(apply?.group).toBe(changeset?.group);
	});

	it("posts the new changeset comment before deleting older ones", () => {
		const job = getJob(autoChangesetWorkflow, "changeset");
		const cleanup = getStep(job, "Clean up previous bot comments");
		const comment = (id: number, body: string, login: string) => ({
			id,
			body,
			user: { login },
		});
		const result = runStep(
			cleanup,
			{
				PR_NUMBER: "7",
				NEW_COMMENT_ID: "4",
			},
			{
				"GET repos/o/r/issues/7/comments": JSON.stringify([
					comment(1, "<!-- auto-changeset -->\nold", "better-release[bot]"),
					comment(2, "<!-- auto-changeset -->\nspoof", "someone"),
					comment(3, "hello", "better-release[bot]"),
					comment(4, "<!-- auto-changeset -->\nnew", "better-release[bot]"),
					comment(
						5,
						"<!-- auto-changeset -->\n- [x] **Commit this changeset** to the PR",
						"better-release[bot]",
					),
				]),
			},
		);

		expect(job.steps.indexOf(cleanup)).toBeGreaterThan(
			job.steps.indexOf(getStep(job, "Post skip explanation")),
		);
		expect(job.steps.indexOf(cleanup)).toBeGreaterThan(
			job.steps.indexOf(getStep(job, "Post changeset comment")),
		);
		expect(result.writes).toEqual(["DELETE repos/o/r/issues/comments/1"]);
	});

	it("skips the changeset commit when the branch already has it", () => {
		const commit = getStep(
			getJob(autoChangesetWorkflow, "apply"),
			"Commit changeset",
		);
		const run = (newTreeSha: string) =>
			runStep(
				commit,
				{
					PR_NUMBER: "7",
					COMMENT_ID: "55",
					HEAD_REF: "feat/x",
					SENDER: "maintainer",
				},
				{
					"GET repos/o/r/issues/comments/55": JSON.stringify({
						body: '<!-- auto-changeset -->\n```md\n---\n"better-auth": patch\n---\n\nFix\n```\n\n- [x] **Commit this changeset** to the PR',
					}),
					"GET repos/o/r/git/ref/heads/feat/x": JSON.stringify({
						ref: "refs/heads/feat/x",
						object: { sha: "head-commit" },
					}),
					"GET repos/o/r/git/commits/head-commit": JSON.stringify({
						tree: { sha: "head-tree" },
					}),
					"GET repos/o/r/pulls/7/files": "[]",
					"POST repos/o/r/git/blobs": JSON.stringify({ sha: "blob" }),
					"POST repos/o/r/git/trees": JSON.stringify({ sha: newTreeSha }),
					"POST repos/o/r/git/commits": JSON.stringify({ sha: "new-commit" }),
				},
			);

		const fresh = run("new-tree");
		const retry = run("head-tree");

		expect(fresh.status).toBe(0);
		expect(fresh.writes).toContain("PATCH repos/o/r/git/refs/heads/feat/x");
		expect(retry.status).toBe(0);
		expect(retry.writes).not.toContain("POST repos/o/r/git/commits");
		expect(retry.writes).not.toContain("PATCH repos/o/r/git/refs/heads/feat/x");
		expect(retry.writes).toContain("PATCH repos/o/r/issues/comments/55");
	});

	it("bounds every job a comment or issue can start", () => {
		expect(commentWorkflows.map(({ name }) => name)).toContain("claude.yml");
		for (const { id, job } of commentJobs) {
			expect(job["timeout-minutes"], id).toBeGreaterThan(0);
		}
	});

	it("bounds Claude runs and keeps the action's write gate", () => {
		const claude = getJob(claudeWorkflow, "claude");
		const action = claude.steps.find((step) =>
			step.uses?.startsWith("anthropics/claude-code-action@"),
		);

		expect(claudeWorkflow.workflow.on).toMatchObject({
			issues: { types: ["opened"] },
		});
		expect(claude.permissions).not.toHaveProperty("id-token");
		expect(action?.with?.claude_args).toContain("--max-turns");
		expect(action?.with).not.toHaveProperty("allowed_non_write_users");
		expect(action?.with).not.toHaveProperty("allowed_bots");
	});
});
