import { getLLMNotFound } from "@/lib/llm-text";

export function GET(request: Request) {
	return new Response(getLLMNotFound(new URL(request.url).pathname), {
		status: 404,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}
