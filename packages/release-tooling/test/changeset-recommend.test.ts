import { describe, expect, it, vi } from "vitest";
import { recommendChangeset } from "../src/changesets/recommend.ts";
import type { GitHubPullRequest, GitHubReader } from "../src/github.ts";

// Keeps the recommendation offline: it falls back to deterministic copy.
vi.mock("../src/changesets/rewrite.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/changesets/rewrite.ts")>()),
	rewriteChangesetDescription: async () => {
		throw new Error("offline");
	},
}));

function githubReader(pullRequest: GitHubPullRequest): GitHubReader {
	return {
		async getPullRequest() {
			return pullRequest;
		},
		async getCommitAuthors() {
			return [];
		},
		async getReleaseBody() {
			return null;
		},
	};
}

async function recommend(
	files: Pick<GitHubPullRequest, "changedFiles" | "addedFiles">,
	force: boolean,
) {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const outputs = new Map<string, string>();
	await recommendChangeset(
		githubReader({
			number: 42,
			title: "fix(session): prevent duplicate refreshes",
			body: "",
			author: "octocat",
			headRef: "fix/session",
			baseRef: "main",
			labels: [],
			isFork: false,
			diff: "",
			...files,
		}),
		{
			force,
			prNumber: 42,
			output: (name, value) => outputs.set(name, value),
		},
	);
	return outputs;
}

const packageFile = "packages/better-auth/src/session.ts";

describe("changeset recommendation", () => {
	it("skips private release-tooling changes", async () => {
		const outputs = await recommend(
			{
				changedFiles: ["packages/release-tooling/src/release-notes/render.ts"],
				addedFiles: [],
			},
			true,
		);

		expect(outputs).toEqual(
			new Map([
				["skip", "true"],
				["skip_reason", "no publishable package files changed"],
			]),
		);
	});

	it("recommends a changeset when the pull request only deletes one", async () => {
		const outputs = await recommend(
			{
				changedFiles: [".changeset/old-fix.md", packageFile],
				addedFiles: [],
			},
			false,
		);

		expect(outputs.get("skip")).toBe("false");
		expect(outputs.get("bump")).toBe("patch");
	});

	it.each([
		["deleted", [".changeset/old-fix.md", packageFile]],
		["edited", [".changeset/pending-fix.md", packageFile]],
	])(
		"does not offer to replace a changeset the pull request %s",
		async (_, changedFiles) => {
			const outputs = await recommend({ changedFiles, addedFiles: [] }, true);

			expect(outputs.get("skip")).toBe("false");
			expect(outputs.has("has_existing")).toBe(false);
		},
	);

	it("offers to replace a changeset the pull request added", async () => {
		const outputs = await recommend(
			{
				changedFiles: [".changeset/my-fix.md", packageFile],
				addedFiles: [".changeset/my-fix.md", packageFile],
			},
			true,
		);

		expect(outputs.get("skip")).toBe("false");
		expect(outputs.get("has_existing")).toBe("true");
	});
});
