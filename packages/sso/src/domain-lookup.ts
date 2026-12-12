import { chunkArray, findAllPages } from "@better-auth/core/db/internal";
import type { DBAdapter } from "better-auth";
import { assertDomainClaimsMigrated, domainKey } from "./domain-claims";
import type { SSOOptions, SSOProvider } from "./types";
import { domainSuffixes, parseProviderDomains } from "./utils";

type Provider = SSOProvider<SSOOptions>;
type RoutingFields = Pick<Provider, "domain"> & {
	id: string;
	domainVerified?: boolean | null;
};

function matchingRank(domain: string, suffixes: string[]) {
	if (domain.trim().toLowerCase() === suffixes[0]) return 0;
	const aliases = parseProviderDomains(domain) ?? [];
	return suffixes.findIndex((suffix) => aliases.includes(suffix));
}

export async function findProviderByDomain(
	adapter: DBAdapter,
	domain: string,
	requireVerified: boolean,
): Promise<Provider | null> {
	await assertDomainClaimsMigrated(adapter);
	const normalized = domain.trim().toLowerCase();
	const suffixes = domainSuffixes(normalized);
	const keys = await Promise.all(suffixes.map(domainKey));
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
		return provider && matchingRank(provider.domain, suffixes) >= 0
			? provider
			: null;
	}

	const rows: RoutingFields[] = [];
	const select = ["id", "domain"];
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
	const candidates = rows.flatMap((provider) => {
		const rank = matchingRank(provider.domain, suffixes);
		return rank < 0 ? [] : [{ provider, rank }];
	});
	const eligible = candidates.filter(
		({ provider }) => !requireVerified || provider.domainVerified === true,
	);
	// An unverified match lets the endpoint return its verification error.
	let match = candidates[0]?.provider;
	if (eligible.length) {
		const bestRank = eligible.reduce(
			(best, candidate) => Math.min(best, candidate.rank),
			Infinity,
		);
		const closest = eligible.filter((candidate) => candidate.rank === bestRank);
		if (closest.length !== 1) return null;
		match = closest[0]!.provider;
	}
	if (!match) return null;
	return adapter.findOne<Provider>({
		model: "ssoProvider",
		where: [
			{ field: "id", value: match.id },
			{ field: "domain", value: match.domain },
			...(requireVerified
				? [
						{
							field: "domainVerified",
							value: match.domainVerified ?? null,
						},
					]
				: []),
		],
	});
}
