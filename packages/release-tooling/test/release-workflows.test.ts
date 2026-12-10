import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const workflowDirectory = resolve(
	import.meta.dirname,
	"../../../.github/workflows",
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

const workflowJobSchema = z.looseObject({
	"continue-on-error": z.union([z.boolean(), z.string()]).optional(),
	if: z.string().optional(),
	needs: z.union([z.string(), z.array(z.string())]).optional(),
	outputs: z.record(z.string(), workflowValueSchema).optional(),
	permissions: z.record(z.string(), z.string()).optional(),
	concurrency: z
		.looseObject({
			group: z.string(),
			"cancel-in-progress": z.union([z.boolean(), z.string()]),
		})
		.optional(),
	uses: z.string().optional(),
	with: z.record(z.string(), workflowValueSchema).optional(),
	steps: z.array(workflowStepSchema).optional(),
	"timeout-minutes": z.number().positive().optional(),
});

const workflowSchema = z.looseObject({
	on: z
		.looseObject({
			workflow_call: workflowCallSchema.optional(),
		})
		.optional(),
	concurrency: z
		.looseObject({
			group: z.string(),
			"cancel-in-progress": z.boolean(),
		})
		.optional(),
	jobs: z.record(z.string(), workflowJobSchema),
});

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

function getSteps(job: WorkflowJob): WorkflowStep[] {
	return job.steps ?? [];
}

function getStep(job: WorkflowJob, name: string): WorkflowStep {
	const step = getSteps(job).find((candidate) => candidate.name === name);
	if (!step) throw new Error("Missing workflow step: " + name);
	return step;
}

function actionReferences(job: WorkflowJob): string[] {
	return getSteps(job).flatMap((step) => (step.uses ? [step.uses] : []));
}

function appTokenPermissions(step: WorkflowStep) {
	return Object.fromEntries(
		Object.entries(step.with ?? {}).filter(([key]) =>
			key.startsWith("permission-"),
		),
	);
}

const authorizeWorkflow = readWorkflow("_authorize-collaborator.yml");
const commandWorkflow = readWorkflow("release-notes-command.yml");
const ciWorkflow = readWorkflow("ci.yml");
const draftWorkflow = readWorkflow("release-notes-draft.yml");
const promoteWorkflow = readWorkflow("promote.yml");
const releaseWorkflow = readWorkflow("release.yml");
const autoChangesetWorkflow = readWorkflow("auto-changeset.yml");
const autoRetargetWorkflow = readWorkflow("auto-retarget.yml");
const claudeWorkflow = readWorkflow("claude.yml");
const npmDistTagWorkflow = readWorkflow("npm-dist-tag.yml");
const verifyChangesetsWorkflow = readWorkflow("verify-changesets.yml");
const backportWorkflow = readWorkflow("backport.yml");

describe("release notes command security", () => {
	it("bounds every privileged release job", () => {
		for (const file of [
			authorizeWorkflow,
			commandWorkflow,
			draftWorkflow,
			promoteWorkflow,
			releaseWorkflow,
			autoChangesetWorkflow,
			autoRetargetWorkflow,
			claudeWorkflow,
			npmDistTagWorkflow,
			verifyChangesetsWorkflow,
			backportWorkflow,
		]) {
			for (const job of Object.values(file.workflow.jobs)) {
				if (job.uses?.startsWith("./.github/workflows/")) {
					const calleeName = job.uses.slice("./.github/workflows/".length);
					const callee = readWorkflow(calleeName);
					for (const calleeJob of Object.values(callee.workflow.jobs)) {
						expect(calleeJob["timeout-minutes"]).toBeGreaterThan(0);
					}
					continue;
				}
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
		const checkout = getSteps(generate).find((step) =>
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
		]) {
			for (const job of Object.values(file.workflow.jobs)) {
				for (const reference of actionReferences(job)) {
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
			getJob(autoChangesetWorkflow, "inspect-apply"),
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
		const steps = getSteps(release);
		const stepNames = steps.map((step) => step.name);
		const approvalIndex = stepNames.indexOf("Resolve approved release notes");
		const publishIndex = stepNames.indexOf(
			"Create Release Pull Request or Publish",
		);

		expect(approvalIndex).toBeGreaterThan(-1);
		expect(publishIndex).toBeGreaterThan(approvalIndex);
		expect(steps[approvalIndex]?.run).toContain(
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
		const steps = getSteps(release);
		const guardIndex = steps.indexOf(guard);
		const publishIndex = steps.indexOf(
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

describe("backport workflow", () => {
	it("retains narrowly scoped credentials for the backport push", () => {
		const backport = getJob(backportWorkflow, "backport");
		const token = getStep(backport, "Generate App Token");
		const checkout = (backport.steps ?? []).find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);

		expect(backport.permissions).toEqual({
			contents: "write",
			"pull-requests": "write",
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
		const checkout = (changeset.steps ?? []).find((step) =>
			step.uses?.startsWith("actions/checkout@"),
		);

		expect(checkout?.with?.ref).toContain("github.sha");
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		expect(getStep(changeset, "Install release tooling").run).toContain(
			"pnpm install --frozen-lockfile --filter @better-auth/release-tooling",
		);
	});

	it("limits auto-changeset App tokens to each job's permissions", () => {
		const generateToken = getStep(
			getJob(autoChangesetWorkflow, "changeset"),
			"Generate App Token",
		);
		const applyToken = getStep(
			getJob(autoChangesetWorkflow, "apply"),
			"Generate App Token",
		);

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

	it("does not require public changesets for private release tooling", () => {
		const check = getStep(
			getJob(verifyChangesetsWorkflow, "verify"),
			"Check package changes require changeset",
		);

		expect(check.run).toContain(":(exclude)packages/release-tooling/**");
	});
});

describe("workflow permission gating and input parsing", () => {
	it("checks effective collaborator permission in a zero-permission reusable workflow", () => {
		const job = getJob(authorizeWorkflow, "authorize");
		const step = getStep(job, "Check effective collaborator permission");

		expect(job.permissions).toEqual({});
		expect(actionReferences(job)).toEqual([]);
		expect(step.env?.GH_TOKEN).toBe("${{ github.token }}");
		expect(step.run).toContain(
			"repos/${GITHUB_REPOSITORY}/collaborators/${encoded}/permission",
		);
		expect(step.run).toContain("admin|maintain|write");
		expect(step.run).toContain("TRIGGERING_ACTOR");
		expect(step.run).toContain("run_attempt=");
	});

	it("gates auto-changeset, backport, and claude on the shared collaborator gate", () => {
		for (const file of [
			autoChangesetWorkflow,
			backportWorkflow,
			claudeWorkflow,
		]) {
			expect(file.content).not.toContain("author_association");
		}

		const authChangeset = getJob(autoChangesetWorkflow, "authorize-changeset");
		const changeset = getJob(autoChangesetWorkflow, "changeset");
		const authApply = getJob(autoChangesetWorkflow, "authorize-apply");
		const reportBlocked = getJob(autoChangesetWorkflow, "report-blocked");
		const apply = getJob(autoChangesetWorkflow, "apply");
		expect(authChangeset.uses).toBe(
			"./.github/workflows/_authorize-collaborator.yml",
		);
		expect(authChangeset.permissions).toEqual({});
		expect(authApply.uses).toBe(
			"./.github/workflows/_authorize-collaborator.yml",
		);
		expect(authApply.permissions).toEqual({});
		expect(autoChangesetWorkflow.workflow.concurrency).toBeUndefined();
		expect(changeset.concurrency).toEqual({
			group: "auto-changeset-${{ github.event.issue.number }}",
			"cancel-in-progress": false,
		});
		expect(reportBlocked.concurrency).toEqual(changeset.concurrency);
		expect(apply.concurrency).toEqual(changeset.concurrency);
		expect(autoChangesetWorkflow.content).not.toContain("PR_AUTHOR");
		expect(autoChangesetWorkflow.content).toContain("changes.body.from");
		expect(getStep(apply, "Commit changeset").run).toContain(".body == $body");
		expect(getStep(apply, "Commit changeset").run).toContain(
			'select(.status == "added")',
		);
		const staleChangeset = getJob(
			autoChangesetWorkflow,
			"require-fresh-changeset-authorization",
		);
		expect(staleChangeset.permissions).toEqual({});
		expect(staleChangeset.needs).toEqual(["authorize-changeset", "changeset"]);
		expect(staleChangeset.if).toContain("!cancelled()");
		expect(staleChangeset.if).toContain(
			"needs.authorize-changeset.result == 'success'",
		);

		const staleApply = getJob(
			autoChangesetWorkflow,
			"require-fresh-apply-authorization",
		);
		expect(staleApply.permissions).toEqual({});
		expect(staleApply.needs).toEqual([
			"authorize-apply",
			"inspect-apply",
			"report-blocked",
			"apply",
		]);
		expect(staleApply.if).toContain("!cancelled()");
		expect(staleApply.if).toContain(
			"needs.authorize-apply.result == 'success'",
		);

		const authBackport = getJob(backportWorkflow, "authorize");
		const backport = getJob(backportWorkflow, "backport");
		expect(authBackport.uses).toBe(
			"./.github/workflows/_authorize-collaborator.yml",
		);
		expect(authBackport.permissions).toEqual({});
		expect(authBackport.with?.principal).toContain("merged_by.login");
		expect(backportWorkflow.workflow.concurrency).toBeUndefined();
		expect(backport.concurrency?.["cancel-in-progress"]).toBe(false);
		const staleBackport = getJob(
			backportWorkflow,
			"require-fresh-authorization",
		);
		expect(staleBackport.permissions).toEqual({});
		expect(staleBackport.needs).toEqual(["authorize", "inspect", "backport"]);
		expect(staleBackport.if).toContain("!cancelled()");
		expect(staleBackport.if).toContain("needs.authorize.result == 'success'");

		const authClaude = getJob(claudeWorkflow, "authorize");
		const claude = getJob(claudeWorkflow, "claude");
		expect(authClaude.uses).toBe(
			"./.github/workflows/_authorize-collaborator.yml",
		);
		expect(authClaude.permissions).toEqual({});
		expect(claudeWorkflow.content).not.toContain("assigned");
		expect(claude.permissions).not.toHaveProperty("id-token");
		expect(claude.concurrency?.group).toContain("claude-");
		expect(claude.concurrency?.["cancel-in-progress"]).toBe(false);
		const staleClaude = getJob(claudeWorkflow, "require-fresh-authorization");
		expect(staleClaude.permissions).toEqual({});
		expect(staleClaude.needs).toEqual(["authorize", "claude"]);
		expect(staleClaude.if).toContain("!cancelled()");
		expect(staleClaude.if).toContain("needs.authorize.result == 'success'");
	});

	it("splits auto-retarget inspection onto GITHUB_TOKEN with file and blob caps", () => {
		const inspect = getJob(autoRetargetWorkflow, "inspect");
		const retarget = getJob(autoRetargetWorkflow, "retarget");
		const detect = getStep(inspect, "Detect max bump type from changesets");
		const token = getStep(retarget, "Generate App Token");

		expect(autoRetargetWorkflow.workflow.concurrency?.group).toContain(
			"auto-retarget-",
		);
		expect(actionReferences(inspect)).not.toContainEqual(
			expect.stringContaining("create-github-app-token@"),
		);
		expect(detect.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
		expect(detect.run).toContain("MAX_CHANGESET_FILES=");
		expect(detect.run).toContain("MAX_BLOB_BYTES=");
		expect(detect.run).toContain("git/blobs/");
		expect(detect.run).not.toContain("contents/$f");
		expect(appTokenPermissions(token)).toEqual({
			"permission-contents": "read",
			"permission-pull-requests": "write",
			"permission-issues": "write",
		});
	});

	it("validates npm-dist-tag inputs without NPM_TOKEN and terminates npm flags", () => {
		const job = getJob(npmDistTagWorkflow, "dist-tag");
		const validate = getStep(job, "Validate inputs");
		const publish = getStep(job, "Add dist-tag");

		expect(validate.env).not.toHaveProperty("NODE_AUTH_TOKEN");
		expect(validate.run).toContain("allowlist.has(pkg)");
		expect(validate.run).toContain("strictSemver");
		expect(publish.run).toContain(
			'npm dist-tag add -- "${PACKAGE}@${VERSION}" "${TAG}"',
		);
	});

	it("validates verify-changesets with set -f, NUL-delimited git diff, and --diff-filter=d", () => {
		const verify = getJob(verifyChangesetsWorkflow, "verify");
		const changed = getStep(verify, "Get changed changeset files");
		const validate = getStep(verify, "Validate changeset files");

		expect(changed.run).toContain("set -f");
		expect(changed.run).toContain("git diff -z --no-renames --diff-filter=d");
		expect(changed.run).not.toContain("--diff-filter=dr");
		expect(changed.run).not.toContain("files<<EOF");
		expect(validate.run).toContain("set -f");
		expect(validate.run).toContain("while IFS= read -r -d '' f;");
		expect(validate.run).not.toContain("for f in $CHANGESET_FILES");
	});
});
