import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { remarkNpm } from "fumadocs-core/mdx-plugins/remark-npm";
import { remark } from "remark";
import remarkMdx from "remark-mdx";
import { expect, it } from "vitest";
import { GET as docsFull } from "@/app/docs/llms-full.txt/route";
import { GET as rootFull } from "@/app/llms-full.txt/route";
import { installGroupId, processedMarkdownOptions } from "./llm-markdown";

it("renders package commands inside steps as fenced shell blocks", async () => {
	const processor = remark()
		.use(remarkMdx)
		.use(remarkNpm, { persist: { id: installGroupId } })
		.use(remarkLLMs, { ...processedMarkdownOptions, _data: true });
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
	const file = { data: { markdown: "" } };
	await processor.run(processor.parse(input), file);

	const { markdown } = file.data;
	expect(markdown).toContain("### Install");
	expect(markdown).not.toContain("<CodeBlockTab");
	expect(markdown).toMatch(/^```bash\nnpm install better-auth\n```$/m);
	expect(markdown.match(/^```bash$/gm)).toHaveLength(4);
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
	expect(body).toContain("https://mcp.better-auth.com/mcp");
});
