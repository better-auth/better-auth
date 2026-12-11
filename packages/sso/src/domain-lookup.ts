import { chunkArray, findAllPages } from "@better-auth/core/db/internal";
import type { DBAdapter } from "better-auth";
import { assertDomainClaimsMigrated, domainKey } from "./domain-claims";
import type { SSOOptions, SSOProvider } from "./types";
import { domainMatches, parseProviderDomains } from "./utils";

type Provider = SSOProvider<SSOOptions>;
type RoutingFields = Pick<Provider, "providerId" | "domain"> & {
	id: string;
	domainVerified?: boolean | null;
};

function lookupDomains(domain: string) {
	const domains = [domain];
	// Keep the full exact key for legacy values. A DNS hostname suffix can
	// contain at most 253 characters, even when the input has a longer prefix.
	let dot = domain.indexOf(".", Math.max(0, domain.length - 254));
	while (dot !== -1 && dot < domain.length - 1) {
		domains.push(domain.slice(dot + 1));
		dot = domain.indexOf(".", dot + 1);
	}
	return domains;
}

export async function findProviderByDomain(
	adapter: DBAdapter,
	domain: string,
	requireVerified: boolean,
): Promise<Provider | null> {
	await assertDomainClaimsMigrated(adapter);
	const normalized = domain.trim().toLowerCase();
	const keys = await Promise.all(lookupDomains(normalized).map(domainKey));
	const ids = new Set<string>();
	for (const values of chunkArray(keys)) {
		const claims = await findAllPages<{ id: string; providerId: string }>(
			adapter,
			{
				model: "ssoDomainClaim",
				where: [{ field: "domainKey", operator: "in", value: values }],
				select: ["id", "providerId"],
			},
		);
		for (const claim of claims) ids.add(claim.providerId);
	}

	const providerIds = Array.from(ids);
	if (providerIds.length === 1) {
		const provider = await adapter.findOne<Provider>({
			model: "ssoProvider",
			where: [{ field: "id", value: providerIds[0]! }],
		});
		return provider &&
			(provider.domain.trim().toLowerCase() === normalized ||
				domainMatches(normalized, provider.domain))
			? provider
			: null;
	}

	const rows: RoutingFields[] = [];
	const select = ["id", "providerId", "domain"];
	if (requireVerified) select.push("domainVerified");
	for (const values of chunkArray(providerIds)) {
		rows.push(
			...(await adapter.findMany<RoutingFields>({
				model: "ssoProvider",
				where: [{ field: "id", operator: "in", value: values }],
				select,
				limit: values.length,
			})),
		);
	}
	rows.sort((a, b) =>
		a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0,
	);
	const matches = rows
		.map((provider) => {
			const stored = provider.domain.trim().toLowerCase();
			const aliases = (parseProviderDomains(provider.domain) ?? []).filter(
				(alias) => normalized === alias || normalized.endsWith(`.${alias}`),
			);
			return {
				provider,
				stored,
				aliases,
				eligible: !requireVerified || provider.domainVerified === true,
			};
		})
		.filter((row) => row.stored === normalized || row.aliases.length > 0);
	const match =
		matches.find((row) => row.eligible && row.stored === normalized) ??
		matches.find((row) => row.eligible) ??
		matches.find((row) => row.stored === normalized) ??
		matches[0];
	if (!match) return null;
	if (
		match.eligible &&
		matches.some(
			(row) =>
				row !== match &&
				row.eligible &&
				(row.stored === match.stored ||
					row.aliases.some((alias) => match.aliases.includes(alias))),
		)
	) {
		return null;
	}
	return adapter.findOne<Provider>({
		model: "ssoProvider",
		where: [
			{ field: "id", value: match.provider.id },
			{ field: "domain", value: match.provider.domain },
			...(requireVerified
				? [
						{
							field: "domainVerified",
							value: match.provider.domainVerified ?? null,
						},
					]
				: []),
		],
	});
}
