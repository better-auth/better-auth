import type { LLMsOptions } from "fumadocs-core/mdx-plugins/remark-llms";

export const installGroupId = "persist-install";

export const processedMarkdownOptions = {
	mdxAsPlaceholder: ["APIMethod"],
	stringify(node, _parent, state, info) {
		if (node.type !== "mdxJsxFlowElement") return;

		// Nested MDX wrappers indent fences into literal code in CommonMark.
		if (node.name === "Steps" || node.name === "Step") {
			return state.containerFlow(node, info);
		}

		if (
			node.name === "CodeBlockTabs" &&
			node.attributes.some(
				(attr) =>
					attr.type === "mdxJsxAttribute" &&
					attr.name === "groupId" &&
					attr.value === installGroupId,
			)
		) {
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
