import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { NewChangeset, ReleasePlan } from "@changesets/types";
import { runGit } from "../git.ts";

const bumpOrder = ["none", "patch", "minor", "major"] as const;
const changesetFileName = /^[a-z][a-z0-9-]*\.md$/;
const patchOnlyBranch = /^(main|v\d+\.\d+\.x)$/;
const statusTimeoutMs = 120_000;

/**
 * Matches the files `changeset status` reads: top-level `.changeset/*.md`
 * except the README.
 */
export function isChangesetFile(path: string) {
	const [directory, name, ...nested] = path.split("/");
	return (
		directory === ".changeset" &&
		nested.length === 0 &&
		!!name?.endsWith(".md") &&
		name.toLowerCase() !== "readme.md"
	);
}

/**
 * The highest bump the authors declared, ignoring `fixed` groups and
 * dependents that `changeset version` would bump along with them.
 */
export function highestBump(changesets: Pick<NewChangeset, "releases">[]) {
	const declared = new Set(
		changesets.flatMap(({ releases }) => releases.map(({ type }) => type)),
	);
	return bumpOrder.findLast((type) => declared.has(type)) ?? "none";
}

function changedFiles(cwd: string, since: string) {
	return runGit([
		"-C",
		cwd,
		"diff",
		"--name-only",
		"-z",
		"--diff-filter=d",
		`${since}...HEAD`,
		"--",
		".changeset",
	])
		.split("\0")
		.filter(Boolean);
}

function readReleasePlan(cwd: string, since: string): ReleasePlan | null {
	const cli = createRequire(import.meta.url).resolve("@changesets/cli");
	const directory = mkdtempSync(join(tmpdir(), "changeset-status-"));
	const output = join(directory, "plan.json");
	const status = spawnSync(
		process.execPath,
		[cli, "status", `--since=${since}`, `--output=${output}`],
		{
			cwd,
			stdio: "inherit",
			timeout: statusTimeoutMs,
		},
	);
	const text = status.status === 0 ? readFileSync(output, "utf-8") : null;
	rmSync(directory, { recursive: true, force: true });
	return text === null ? null : JSON.parse(text);
}

interface VerifyChangesetsOptions {
	cwd: string;
	/** Git ref the pull request branched from. */
	since: string;
	/** Branch the pull request targets. */
	baseRef: string;
	/** Whether the pull request carries the skip-changeset label. */
	skipChangeset: boolean;
}

/**
 * Applies the repository rules on top of `changeset status`, which finds,
 * parses and validates the changesets.
 */
export function verifyChangesets(
	options: VerifyChangesetsOptions,
): { file?: string; message: string }[] {
	const { cwd, since, baseRef, skipChangeset } = options;
	const present = changedFiles(cwd, since);
	const fileProblems = present.flatMap((file) => {
		// `changeset status` follows symlinks when it reads changesets.
		if (lstatSync(join(cwd, file)).isSymbolicLink()) {
			return [{ file, message: `${file} is a symlink, which is not allowed.` }];
		}
		if (file === ".changeset/pre.json" && baseRef === "main") {
			return [
				{
					file,
					message:
						".changeset/pre.json must not be committed to main. Pre-release mode belongs on the 'next' branch only.",
				},
			];
		}
		if (isChangesetFile(file) && !changesetFileName.test(basename(file))) {
			return [
				{
					file,
					message: `${file} has an invalid filename. Use only lowercase letters, digits, and hyphens.`,
				},
			];
		}
		return [];
	});
	if (fileProblems.length > 0) return fileProblems;

	if (skipChangeset && !present.some(isChangesetFile)) return [];

	const plan = readReleasePlan(cwd, since);
	if (!plan) {
		return [
			{
				message:
					"changeset status failed. See the log above. If a changeset is missing, add one with 'pnpm changeset' or add the 'skip-changeset' label.",
			},
		];
	}
	if (!patchOnlyBranch.test(baseRef)) return [];

	return plan.changesets.flatMap((changeset) => {
		const bump = highestBump([changeset]);
		if (bump !== "minor" && bump !== "major") return [];
		return [
			{
				file: `.changeset/${changeset.id}.md`,
				message: `Changeset declares a '${bump}' bump. Only 'patch' bumps are allowed on '${baseRef}'. Target 'next' for minor and major changes.`,
			},
		];
	});
}
