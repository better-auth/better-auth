import type { LLMsOptions } from "fumadocs-core/mdx-plugins/remark-llms";

export const installGroupId = "persist-install";

type MarkdownNode = Parameters<NonNullable<LLMsOptions["stringify"]>>[0];

function attribute(node: MarkdownNode, name: string) {
	if (node.type !== "mdxJsxFlowElement") return;
	for (const attr of node.attributes) {
		if (attr.type === "mdxJsxAttribute" && attr.name === name) {
			return typeof attr.value === "string" ? attr.value : undefined;
		}
	}
}

function isInstallGroup(node: MarkdownNode) {
	return (
		node.type === "mdxJsxFlowElement" &&
		node.name === "CodeBlockTabs" &&
		attribute(node, "groupId") === installGroupId
	);
}

function isInstallTab(node: MarkdownNode) {
	return (
		node.type === "mdxJsxFlowElement" &&
		node.name === "Tab" &&
		node.children.some(isInstallGroup)
	);
}

export const processedMarkdownOptions = {
	mdxAsPlaceholder: ["APIMethod"],
	stringify(node, _parent, state, info) {
		if (node.type !== "mdxJsxFlowElement") return;

		// Nested MDX wrappers indent fences into literal code in CommonMark.
		if (
			node.name === "Steps" ||
			(node.name === "Tabs" && node.children.some(isInstallTab))
		) {
			return state.containerFlow(node, info);
		}

		if (node.name === "Step" || isInstallTab(node)) {
			const label = attribute(node, node.name === "Step" ? "title" : "value");
			const content = state.containerFlow(node, info);
			return label ? `### ${label}\n\n${content}` : content;
		}

		if (isInstallGroup(node)) {
			// Keep each package manager's command, omitting the tab controls.
			const children = node.children.flatMap((child) =>
				child.type === "mdxJsxFlowElement" && child.name === "CodeBlockTab"
					? child.children
					: [],
			);
			return state.containerFlow({ ...node, children }, info);
		}
	},
} satisfies LLMsOptions;
