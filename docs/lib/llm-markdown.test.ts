import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { remarkNpm } from "fumadocs-core/mdx-plugins/remark-npm";
import { remark } from "remark";
import remarkMdx from "remark-mdx";
import { expect, it } from "vitest";
import { GET as docsFull } from "@/app/docs/llms-full.txt/route";
import { GET as rootFull } from "@/app/llms-full.txt/route";
import { installGroupId, processedMarkdownOptions } from "./llm-markdown";

async function renderMarkdown(input: string) {
	const processor = remark()
		.use(remarkMdx)
		.use(remarkNpm, { persist: { id: installGroupId } })
		.use(remarkLLMs, { ...processedMarkdownOptions, _data: true });
	const file = { data: { markdown: "" } };
	await processor.run(processor.parse(input), file);
	return file.data.markdown;
}

it("renders package commands inside steps as fenced shell blocks", async () => {
	const input = [
		"<Steps>",
		"  <Step>",
		"    ### Install",
		"",
		"    ```package-install",
		"    better-auth",
		"    ```",
		"  </Step>",
		"</Steps>",
	].join("\n");
	const markdown = await renderMarkdown(input);
	expect(markdown).toContain("### Install");
	expect(markdown).not.toContain("<CodeBlockTab");
	expect(markdown).toMatch(/^```bash\nnpm install better-auth\n```$/m);
	expect(markdown.match(/^```bash$/gm)).toHaveLength(4);
});

it("keeps step and tab labels around nested install commands", async () => {
	const markdown = await renderMarkdown(
		[
			'<Step title="Set up the schema">',
			"  <Tabs>",
			'    <Tab value="migrate">',
			"      ```package-install",
			"      npx auth migrate",
			"      ```",
			"    </Tab>",
			"  </Tabs>",
			"</Step>",
		].join("\n"),
	);
	expect(markdown).toContain("### Set up the schema");
	expect(markdown).toContain("### migrate");
	expect(markdown).not.toMatch(/<\/?(?:Tabs?\b|CodeBlockTab)/);
	expect(markdown).toMatch(/^```bash\nnpx auth migrate\n```$/m);
});

it("leaves unrelated tabs intact", async () => {
	const markdown = await renderMarkdown(
		'<Tabs>\n  <Tab value="React">\n    Example\n  </Tab>\n</Tabs>',
	);
	expect(markdown).toMatch(
		/<Tabs>\s*<Tab value="React">\s*Example\s*<\/Tab>\s*<\/Tabs>/,
	);
});

it.each([
	["/llms-full.txt", rootFull],
	["/docs/llms-full.txt", docsFull],
] as const)("returns a plain-text discovery hint at %s", async (path, get) => {
	const response = get(new Request(`https://better-auth.com${path}`));
	expect(response.status).toBe(404);
	expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
	const body = await response.text();
	expect(body).toContain(path);
	expect(body).toContain("https://better-auth.com/docs/llms.txt");
	expect(body).toContain("https://better-auth.com/llms.txt");
	expect(body).toContain("https://mcp.better-auth.com/mcp");
});
