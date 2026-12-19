import { basename } from "node:path";
import parse from "@changesets/parse";
import type { Octokit } from "@octokit/rest";
import type { GitHubRepository } from "../github.ts";
import { highestBump, isChangesetFile } from "./verify.ts";

// One request reads every changeset, so the cost does not grow with the
// number of changesets a pull request adds.
const changesetDirectoryQuery = `
	query ($owner: String!, $repo: String!, $expression: String!) {
		repository(owner: $owner, name: $repo) {
			object(expression: $expression) {
				... on Tree {
					entries {
						name
						object {
							... on Blob {
								text
								isTruncated
							}
						}
					}
				}
			}
		}
	}
`;

/**
 * Reads the changesets the pull request adds or edits at its head commit and
 * returns the highest declared bump.
 */
export async function detectChangesetBump(
	octokit: Octokit,
	{ owner, repo }: GitHubRepository,
	pullRequest: { number: number; headSha: string },
) {
	const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
		owner,
		repo,
		pull_number: pullRequest.number,
		per_page: 100,
	});
	const changesets = files
		.filter((file) => file.status !== "removed")
		.map((file) => file.filename)
		.filter(isChangesetFile);
	if (changesets.length === 0) return "none";

	const { repository } = await octokit.graphql<{
		repository: {
			object: {
				entries: {
					name: string;
					object: { text: string | null; isTruncated: boolean } | null;
				}[];
			} | null;
		};
	}>(changesetDirectoryQuery, {
		owner,
		repo,
		expression: `${pullRequest.headSha}:.changeset`,
	});
	const blobs = new Map(
		repository.object?.entries.map(({ name, object }) => [name, object]),
	);
	const declared = changesets.map((path) => {
		const blob = blobs.get(basename(path));
		if (typeof blob?.text !== "string" || blob.isTruncated) {
			throw new Error(`Cannot read ${path} at ${pullRequest.headSha}`);
		}
		return parse(blob.text);
	});
	return highestBump(declared);
}
