import { env } from "cloudflare:workers";
import type { BetterAuthOptions } from "better-auth";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";

const options = {
	baseURL: "http://localhost:8787",
	secret: "list-limits-test-secret-at-least-32-characters",
	database: env.DB,
	emailAndPassword: { enabled: true },
	plugins: [organization()],
} satisfies BetterAuthOptions;

const auth = betterAuth(options);

export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/api/auth/")) return auth.handler(request);
		if (url.pathname === "/migrate") {
			const { runMigrations } = await getMigrations(options);
			await runMigrations();
			return new Response(null, { status: 204 });
		}
		if (url.pathname === "/seed/late-owner") {
			const { adapter } = await auth.$context;
			const organizationId = url.searchParams.get("organizationId") ?? "";
			const addMember = async (name: string, role: string) => {
				const user = await adapter.create<{ id: string }>({
					model: "user",
					data: {
						email: `${organizationId}-${name}@example.com`,
						name,
					},
				});
				return adapter.create<{ id: string }>({
					model: "member",
					data: {
						organizationId,
						userId: user.id,
						role,
						createdAt: new Date(),
					},
				});
			};
			for (let i = 0; i < 100; i++) await addMember(`member-${i}`, "member");
			const lateOwner = await addMember("late-owner", "owner");
			return Response.json({ lateOwnerId: lateOwner.id });
		}
		return new Response(null, { status: 404 });
	},
} satisfies ExportedHandler<CloudflareBindings>;
