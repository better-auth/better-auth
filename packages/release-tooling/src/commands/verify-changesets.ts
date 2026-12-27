import { error } from "@actions/core";
import { verifyChangesets } from "../changesets/verify.ts";
import { runCommand } from "../command.ts";
import { runGit } from "../git.ts";

await runCommand(async () => {
	const since = process.env.SINCE;
	if (!since) throw new Error("SINCE is required");
	const baseRef = process.env.BASE_REF;
	if (!baseRef) throw new Error("BASE_REF is required");

	const problems = verifyChangesets({
		cwd: runGit(["rev-parse", "--show-toplevel"]).trim(),
		since,
		baseRef,
		skipChangeset: process.env.SKIP_CHANGESET === "true",
	});
	for (const { file, message } of problems) error(message, { file });
	if (problems.length > 0) process.exitCode = 1;
});
