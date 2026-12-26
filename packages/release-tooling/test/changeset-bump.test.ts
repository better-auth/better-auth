import { describe, expect, it } from "vitest";
import { detectChangesetBump } from "../src/changesets/retarget.ts";
import { createOctokit, parseGitHubRepository } from "../src/github.ts";

const repository = parseGitHubRepository("better-auth/better-auth");
const headSha = "c0ffee";

function changeset(frontmatter: string, summary = "Fix a bug.") {
	return `---\n${frontmatter}\n---\n\n${summary}\n`;
}

function blob(text: string | null, isTruncated = false) {
	return { text, isTruncated };
}

/**
 * Serves one page of pull request files and the `.changeset` directory at the
 * head commit, and records every requested URL.
 */
function createGitHub(
	files: { filename: string; status: string }[],
	directory: Record<string, ReturnType<typeof blob>>,
) {
	const requests: string[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requests.push(url.pathname + url.search);
		if (url.pathname === "/repos/better-auth/better-auth/pulls/7/files") {
			return Response.json(files);
		}
		if (url.pathname === "/graphql") {
			const { variables } = JSON.parse(String(init?.body));
			const entries = Object.entries(directory).map(([name, object]) => ({
				name,
				object,
			}));
			return Response.json({
				data: {
					repository: {
						object:
							variables.expression === `${headSha}:.changeset`
								? { entries }
								: null,
					},
				},
			});
		}
		return Response.json({ message: "Not Found" }, { status: 404 });
	};
	const octokit = createOctokit({
		token: "test-token",
		baseUrl: "https://api.github.test",
		fetch,
	});
	return { octokit, requests };
}

describe("detectChangesetBump", () => {
	it("returns the highest bump declared by the pull request's changesets", async () => {
		const { octokit, requests } = createGitHub(
			[
				{ filename: ".changeset/fix.md", status: "added" },
				{ filename: ".changeset/feature.md", status: "renamed" },
				{ filename: ".changeset/dropped.md", status: "removed" },
				{ filename: ".changeset/README.md", status: "modified" },
				{ filename: ".changeset/pre/notes.md", status: "added" },
				{ filename: "packages/core/src/index.ts", status: "modified" },
			],
			{
				"fix.md": blob(changeset('"better-auth": patch')),
				"feature.md": blob(
					changeset('"better-auth": patch\n"@better-auth/sso": minor'),
				),
				"pending-on-base.md": blob(changeset('"better-auth": major')),
			},
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).resolves.toBe("minor");
		expect(requests).toEqual([
			"/repos/better-auth/better-auth/pulls/7/files?per_page=100",
			"/graphql",
		]);
	});

	it("reads any number of changesets in one request", async () => {
		const names = Array.from({ length: 500 }, (_, index) => `fix-${index}.md`);
		const { octokit, requests } = createGitHub(
			names.map((name) => ({
				filename: `.changeset/${name}`,
				status: "added",
			})),
			Object.fromEntries(
				names.map((name) => [name, blob(changeset('"better-auth": patch'))]),
			),
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).resolves.toBe("patch");
		expect(requests.filter((request) => request === "/graphql")).toHaveLength(
			1,
		);
	});

	it("ignores a bump written in the changeset summary", async () => {
		const { octokit } = createGitHub(
			[{ filename: ".changeset/fix.md", status: "added" }],
			{
				"fix.md": blob(
					changeset(
						'"better-auth": patch',
						'Fix a bug.\n\n---\n"better-auth": major\n---',
					),
				),
			},
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).resolves.toBe("patch");
	});

	it("returns none without reading contents when the pull request has no changesets", async () => {
		const { octokit, requests } = createGitHub(
			[{ filename: "docs/index.mdx", status: "modified" }],
			{},
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).resolves.toBe("none");
		expect(requests).not.toContain("/graphql");
	});

	it.each([
		["truncated", { "fix.md": blob(changeset('"better-auth": major'), true) }],
		["not text", { "fix.md": blob(null) }],
		["missing at the head commit", {}],
	])("rejects a changeset that is %s", async (_, directory) => {
		const { octokit } = createGitHub(
			[{ filename: ".changeset/fix.md", status: "added" }],
			directory,
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).rejects.toThrow(`Cannot read .changeset/fix.md at ${headSha}`);
	});

	it("rejects a malformed changeset", async () => {
		const { octokit } = createGitHub(
			[{ filename: ".changeset/fix.md", status: "added" }],
			{ "fix.md": blob(changeset('"better-auth": huge')) },
		);

		await expect(
			detectChangesetBump(octokit, repository, { number: 7, headSha }),
		).rejects.toThrow('invalid version type "huge"');
	});
});
