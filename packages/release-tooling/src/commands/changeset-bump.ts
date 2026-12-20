import { setOutput } from "../actions-output.ts";
import { detectChangesetBump } from "../changesets/retarget.ts";
import { runCommand } from "../command.ts";
import { createOctokit, parseGitHubRepository } from "../github.ts";

await runCommand(async () => {
	const repository = process.env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("GITHUB_REPOSITORY is required");
	const token = process.env.GH_TOKEN;
	if (!token) throw new Error("GH_TOKEN is required");
	const prNumber = Number(process.env.PR_NUMBER);
	if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
		throw new Error("PR_NUMBER must be a positive integer");
	}
	const headSha = process.env.HEAD_SHA;
	if (!headSha) throw new Error("HEAD_SHA is required");

	const bump = await detectChangesetBump(
		createOctokit({
			token,
			baseUrl: process.env.GITHUB_API_URL,
		}),
		parseGitHubRepository(repository),
		{
			number: prNumber,
			headSha,
		},
	);
	console.log(`Highest declared bump: ${bump}`);
	setOutput("bump", bump);
});
