import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { parseStringBoolean } from "@better-auth/core/oauth2";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import type { User } from "better-auth";
import { APIError } from "better-auth/api";
import { setAccountCookie, setSessionCookie } from "better-auth/cookies";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import type { FlowResult } from "samlify/types/src/flow";

import * as constants from "../constants";
import { assignOrganizationFromProvider } from "../linking";
import {
	computeSSOProviderReference,
	isCurrentSSOProviderReference,
	parseSSOProviderReference,
	SSO_PROVIDER_STATE_KEY,
} from "../provider-reference";
import {
	getSAMLNameIDFormat,
	getSAMLPostAssertionConsumerServiceUrls,
	hasSAMLEncryptedAssertion,
	readSAMLEmail,
	validateAudience,
	validateInResponseTo,
	validateSAMLEncryptionAlgorithms,
	validateSAMLResponseBinding,
	validateSAMLSignatureAlgorithm,
	validateSAMLXmlSignatureAlgorithms,
	validateSingleAssertion,
	verifySAMLAssertionSignature,
} from "../saml";
import type { SAMLConditions } from "../saml/timestamp";
import { validateSAMLTimestamp } from "../saml/timestamp";
import { parseRelayState } from "../saml-state";
import { saml } from "../samlify";
import type {
	SAMLAssertionExtract,
	SAMLConfig,
	SAMLSessionRecord,
	SSOOptions,
	SSOProvider,
	SSOProviderReference,
} from "../types";
import {
	assertSSOUserResolutionAsyncContextSupport,
	assertSSOUserResolutionNativeTransactionSupport,
	assertSSOUserResolutionSessionStorage,
	getFailedSSOAuthenticationResult,
	mapSSOProfile,
	requireSuccessfulSSOAuthentication,
	resolveSSOUser,
} from "../user-resolution";
import {
	isSafeSAMLRedirectPath,
	safeJsonParse,
	validateEmailDomain,
} from "../utils";
import {
	createIdP,
	createSP,
	deriveSAMLServiceProviderPolicy,
	findSAMLProvider,
} from "./helpers";
import { lockSSOProviderForAccountLink } from "./providers";

type RelayState = Awaited<ReturnType<typeof parseRelayState>>;

type IsTrustedOrigin = (
	url: string,
	settings?: { allowRelativePaths: boolean },
) => boolean;

function isSameSSOProviderReference(
	left: SSOProviderReference,
	right: SSOProviderReference,
): boolean {
	if (
		left.providerId !== right.providerId ||
		left.authenticationConfigurationFingerprint !==
			right.authenticationConfigurationFingerprint ||
		left.source.type !== right.source.type
	) {
		return false;
	}
	return left.source.type === "configured"
		? true
		: right.source.type === "persisted" &&
				left.source.recordId === right.source.recordId;
}

function getSafeRedirectCandidate(
	url: string | undefined,
	callbackPathname: string,
	appOrigin: string,
	isTrustedOrigin: IsTrustedOrigin,
): string | undefined {
	if (!url) return;

	if (url.startsWith("/")) {
		if (!isSafeSAMLRedirectPath(url)) return;
		try {
			const absoluteUrl = new URL(url, appOrigin);
			if (
				absoluteUrl.origin !== appOrigin ||
				absoluteUrl.pathname === callbackPathname
			) {
				return;
			}
			return url;
		} catch {
			return;
		}
	}

	let absoluteUrl: URL;
	try {
		absoluteUrl = new URL(url);
	} catch {
		return;
	}

	if (
		absoluteUrl.origin !== appOrigin &&
		!isTrustedOrigin(url, { allowRelativePaths: false })
	) {
		return;
	}

	// A trusted frontend can share the ACS pathname. It only loops when the
	// destination uses the auth server's own origin and callback path.
	if (
		absoluteUrl.origin === appOrigin &&
		absoluteUrl.pathname === callbackPathname
	) {
		return;
	}

	return url;
}

/**
 * Returns the first safe redirect URL from an ordered list of candidates.
 * - Prevents open redirect attacks by validating against trusted origins
 * - Prevents redirect loops by checking if URL points to callback route
 * - Tries the next candidate when a URL is invalid or unsafe
 * - Falls back to appOrigin when no candidate is safe
 */
export function getSafeRedirectUrl(
	candidates: readonly (string | undefined)[],
	callbackPath: string,
	appOrigin: string,
	isTrustedOrigin: IsTrustedOrigin,
): string {
	const callbackPathname = new URL(callbackPath).pathname;
	for (const candidate of candidates) {
		const safeCandidate = getSafeRedirectCandidate(
			candidate,
			callbackPathname,
			appOrigin,
			isTrustedOrigin,
		);
		if (safeCandidate) return safeCandidate;
	}

	return appOrigin;
}

export function buildSAMLRedirectUrl(
	url: string,
	params: Record<string, string>,
): string {
	const searchParams = new URLSearchParams(params);
	try {
		const isRelativePath = url.startsWith("/") && !url.startsWith("//");
		const parsedUrl = new URL(url, "http://better-auth.local");
		for (const [key, value] of searchParams) {
			parsedUrl.searchParams.set(key, value);
		}
		if (isRelativePath) {
			return `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
		}
		return parsedUrl.toString();
	} catch {
		const hashIndex = url.indexOf("#");
		const urlWithoutFragment = hashIndex === -1 ? url : url.slice(0, hashIndex);
		const fragment = hashIndex === -1 ? "" : url.slice(hashIndex);
		const separator = urlWithoutFragment.includes("?") ? "&" : "?";
		return `${urlWithoutFragment}${separator}${searchParams.toString()}${fragment}`;
	}
}

export function getSAMLRedirectCandidates(
	relayStateCallbackUrl: string | undefined,
	samlConfig: SAMLConfig | undefined,
	samlOptions: SSOOptions["saml"] | undefined,
): readonly (string | undefined)[] {
	return [
		relayStateCallbackUrl,
		samlConfig?.idpInitiatedCallbackUrl,
		samlOptions?.idpInitiatedCallbackUrl,
		samlConfig?.callbackUrl,
	];
}

function getExpectedSAMLRecipients(
	config: SAMLConfig,
	baseURL: string,
	providerId: string,
	currentCallbackPath: string,
): string[] {
	const configuredPostAssertionConsumerServiceUrls =
		getSAMLPostAssertionConsumerServiceUrls(config.spMetadata?.metadata);

	return [
		currentCallbackPath,
		`${baseURL}/sso/saml2/sp/acs/${providerId}`,
		...configuredPostAssertionConsumerServiceUrls,
	];
}

/* cspell:ignore INRESPONSETO */
function mapSamlifyParseError(
	errorCode: string,
): { error: string; error_description: string } | null {
	switch (errorCode) {
		case "ERR_INRESPONSETO_MISMATCH":
			return {
				error: "invalid_saml_response",
				error_description: "SAML response InResponseTo mismatch",
			};
		case "ERR_MISSING_INRESPONSETO":
			return {
				error: "invalid_saml_response",
				error_description: "SAML response is missing InResponseTo",
			};
		case "ERR_UNSOLICITED_RESPONSE":
			return {
				error: "unsolicited_response",
				error_description: "IdP-initiated SSO not allowed",
			};
		case "ERR_SUBJECT_UNCONFIRMED":
			return {
				error: "invalid_saml_response",
				error_description:
					"SAML assertion subject confirmation or validity window is invalid",
			};
		case "ERR_EXPIRED_SESSION":
			return {
				error: "invalid_saml_response",
				error_description: "SAML assertion session has expired",
			};
		case "ERR_AUDIENCE_MISMATCH":
			return {
				error: "invalid_saml_response",
				error_description:
					"SAML assertion audience does not match this Service Provider",
			};
		case "ERR_RECIPIENT_MISMATCH":
			return {
				error: "invalid_saml_response",
				error_description:
					"SAML bearer SubjectConfirmationData Recipient does not match this Service Provider",
			};
		case "ERR_REPLAYED_ASSERTION":
			return {
				error: "replay_detected",
				error_description: "SAML assertion has already been used",
			};
		case "ERR_UNDEFINED_ASSERTION_ID":
			return {
				error: "invalid_saml_response",
				error_description: "SAML assertion is missing an ID",
			};
		default:
			return null;
	}
}

export interface SAMLResponseParams {
	SAMLResponse: string;
	RelayState?: string;
	providerId: string;
	currentCallbackPath: string;
	/** Receives the safe error destination after redirect context is resolved. */
	onErrorRedirectResolved?: (url: string) => void;
}

/**
 * Unified SAML response processing pipeline.
 *
 * The `/sso/saml2/sp/acs/:providerId` endpoint delegates to this function.
 * It handles the full lifecycle: provider lookup,
 * SP/IdP construction, response validation, session creation, and redirect
 * URL computation.
 */
export async function processSAMLResponse(
	ctx: any,
	params: SAMLResponseParams,
	options?: SSOOptions,
): Promise<string> {
	const { providerId, currentCallbackPath } = params;
	const appOrigin = new URL(ctx.context.baseURL).origin;

	// 1. Size validation
	const maxResponseSize =
		options?.saml?.maxResponseSize ?? constants.DEFAULT_MAX_SAML_RESPONSE_SIZE;
	if (new TextEncoder().encode(params.SAMLResponse).length > maxResponseSize) {
		throw new APIError("BAD_REQUEST", {
			message: `SAML response exceeds maximum allowed size (${maxResponseSize} bytes)`,
		});
	}

	// 2. Whitespace normalization
	const SAMLResponse = params.SAMLResponse.replace(/\s+/g, "");

	// 3. RelayState parsing
	let relayState: RelayState | null = null;
	let relayStateValidationFailed = false;
	if (params.RelayState) {
		try {
			relayState = await parseRelayState(ctx);
		} catch {
			relayStateValidationFailed = true;
		}
	}

	// 4. Provider lookup (unified: defaultSSO by providerId, then DB fallback)
	const provider: SSOProvider<SSOOptions> | null = await findSAMLProvider(
		providerId,
		options,
		ctx.context.adapter,
	);

	if (!provider?.samlConfig) {
		throw new APIError("NOT_FOUND", {
			message: "No SAML provider found",
		});
	}

	// 5. Domain verification
	if (
		options?.domainVerification?.enabled &&
		!("domainVerified" in provider && provider.domainVerified)
	) {
		throw new APIError("UNAUTHORIZED", {
			message: "Provider domain has not been verified",
		});
	}

	// 6. Config parsing
	const parsedSamlConfig =
		typeof provider.samlConfig === "object"
			? provider.samlConfig
			: safeJsonParse<SAMLConfig>(provider.samlConfig as unknown as string);

	if (!parsedSamlConfig) {
		throw new APIError("BAD_REQUEST", {
			message: "Invalid SAML configuration",
		});
	}

	// 7. SP/IdP construction via helpers
	const sp = createSP(parsedSamlConfig, ctx.context.baseURL, providerId, {
		clockSkew: options?.saml?.clockSkew,
	});
	const idp = createIdP(parsedSamlConfig);

	const redirectCandidates = getSAMLRedirectCandidates(
		relayState?.callbackURL,
		parsedSamlConfig,
		options?.saml,
	);

	const samlRedirectUrl = getSafeRedirectUrl(
		redirectCandidates,
		currentCallbackPath,
		appOrigin,
		(url: string, settings?: { allowRelativePaths: boolean }) =>
			ctx.context.isTrustedOrigin(url, settings),
	);
	const samlErrorRedirectUrl = getSafeRedirectUrl(
		[relayState?.errorURL, samlRedirectUrl],
		currentCallbackPath,
		appOrigin,
		(url: string, settings?: { allowRelativePaths: boolean }) =>
			ctx.context.isTrustedOrigin(url, settings),
	);
	params.onErrorRedirectResolved?.(samlErrorRedirectUrl);
	const redirectOnCodedAPIError = (e: unknown) => {
		if (isAPIError(e) && e.body?.code) {
			throw ctx.redirect(
				buildSAMLRedirectUrl(samlErrorRedirectUrl, {
					error: e.body.code,
					...(e.body.message ? { error_description: e.body.message } : {}),
				}),
			);
		}
	};

	const stateProviderReference = parseSSOProviderReference(
		relayState?.serverContext?.[SSO_PROVIDER_STATE_KEY],
	);

	// 8. Single assertion validation
	// Throws APIError directly (not redirect) since this is a structural issue
	// with the SAMLResponse, not a flow-level error.
	const rawSamlXml = validateSingleAssertion(SAMLResponse);

	// 8b. Pre-decryption encryption algorithm policy
	// Enforced before parseLoginResponse so deprecated key/data encryption
	// algorithms (RSA-1.5, 3DES) are rejected before the SP private key is used.
	validateSAMLEncryptionAlgorithms(rawSamlXml, options?.saml?.algorithms);

	// 9. Response parsing
	let parsedResponse: FlowResult;
	try {
		parsedResponse = await sp.parseLoginResponse(idp, "post", {
			body: {
				SAMLResponse,
				RelayState: params.RelayState || undefined,
			},
		});

		if (!parsedResponse?.extract) {
			throw new Error("Invalid SAML response structure");
		}
	} catch (error) {
		const errorCode = error instanceof Error ? error.message : String(error);
		ctx.context.logger.error("SAML response validation failed", {
			providerId,
			errorCode,
		});
		const mappedError = mapSamlifyParseError(errorCode);
		if (mappedError) {
			throw ctx.redirect(
				buildSAMLRedirectUrl(samlErrorRedirectUrl, mappedError),
			);
		}
		throw new APIError("BAD_REQUEST", {
			message: "Invalid SAML response",
		});
	}

	const { extract } = parsedResponse;
	const samlExtract = extract as SAMLAssertionExtract;
	const samlContent = parsedResponse.samlContent;

	// AudienceRestriction (supporting samlConfig.audience aliases), bearer
	// SubjectConfirmationData Recipient/NotOnOrAfter, and Response Destination
	// (SAML Core §3.2.2) are enforced below in validateSAMLResponseBinding
	// from the verified extract (the SP sets wantAudienceCheck: false).

	// 10. Signature and digest algorithm validation (encryption algorithms validated in 8b)
	// In sign-then-encrypt flows samlify leaves parsedResponse.samlContent
	// encrypted after verification; decrypt once here so the XML
	// signature/digest policy, wantAssertionsSigned, and NameID/@Format
	// extraction inspect the verified Assertion without decrypting twice.
	let verifiedSamlContent = samlContent;
	if (
		hasSAMLEncryptedAssertion(samlContent) &&
		idp.entitySetting.isAssertionEncrypted
	) {
		try {
			verifiedSamlContent = (
				await saml.SamlLib.decryptAssertion(sp, samlContent)
			)[0];
		} catch {
			throw new APIError("BAD_REQUEST", {
				message: "Failed to decrypt SAML assertion",
			});
		}
	}
	validateSAMLSignatureAlgorithm(
		parsedResponse.sigAlg,
		options?.saml?.algorithms,
	);
	validateSAMLXmlSignatureAlgorithms(
		verifiedSamlContent,
		options?.saml?.algorithms,
	);

	// 11. Timestamp validation
	validateSAMLTimestamp(samlExtract.conditions, {
		clockSkew: options?.saml?.clockSkew,
		requireTimestamps: options?.saml?.requireTimestamps,
		logger: ctx.context.logger,
	});

	// 11b. Response binding validation (from verified extract only)
	const expectedAudiences = [
		sp.entityMeta.getEntityID(),
		parsedSamlConfig.audience,
	];
	const expectedRecipients = getExpectedSAMLRecipients(
		parsedSamlConfig,
		ctx.context.baseURL,
		providerId,
		currentCallbackPath,
	);
	const serviceProviderPolicy =
		deriveSAMLServiceProviderPolicy(parsedSamlConfig);
	const clockSkew = options?.saml?.clockSkew ?? constants.DEFAULT_CLOCK_SKEW_MS;
	let bearerNotOnOrAfter: number;
	let bearerInResponseTo: string | undefined;
	try {
		if (serviceProviderPolicy.wantAssertionsSigned) {
			const authenticatedAssertionId = verifySAMLAssertionSignature(
				verifiedSamlContent,
				{
					metadata: idp.entityMeta,
					signatureAlgorithm: idp.entitySetting.requestSignatureAlgorithm,
				},
			);
			if (
				typeof samlExtract.assertionID !== "string" ||
				authenticatedAssertionId !== samlExtract.assertionID
			) {
				throw new APIError("BAD_REQUEST", {
					code: "SAML_ASSERTION_SIGNATURE_REQUIRED",
					message: "SAML assertion signature is required",
				});
			}
		}
		({ bearerNotOnOrAfter, bearerInResponseTo } = validateSAMLResponseBinding(
			samlExtract,
			{
				expectedAudiences,
				expectedRecipients,
				clockSkew,
			},
		));
	} catch (error) {
		if (isAPIError(error)) {
			ctx.context.logger.error("SAML response binding validation failed", {
				providerId,
				code: error.body?.code,
			});
			throw ctx.redirect(
				buildSAMLRedirectUrl(samlErrorRedirectUrl, {
					error: "invalid_saml_response",
					error_description:
						error.body?.message || error.message || "Invalid SAML response",
				}),
			);
		}
		ctx.context.logger.error("SAML response binding validation failed", {
			providerId,
		});
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_saml_response",
				error_description: "SAML response binding could not be validated",
			}),
		);
	}

	// 12. InResponseTo validation
	const authnRequest = await validateInResponseTo(ctx, {
		extract: samlExtract,
		inResponseTo: bearerInResponseTo ?? null,
		providerId,
		options: {
			enableInResponseToValidation: options?.saml?.enableInResponseToValidation,
			allowIdpInitiated: options?.saml?.allowIdpInitiated,
		},
		redirectUrl: samlErrorRedirectUrl,
	});
	const requestProviderReference = authnRequest?.providerReference;
	if (relayStateValidationFailed) {
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_state",
				error_description: "invalid_or_expired_relay_state",
			}),
		);
	}
	if (relayState && !stateProviderReference) {
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_state",
				error_description: "sso_provider_reference_missing_or_invalid",
			}),
		);
	}
	if (
		stateProviderReference &&
		requestProviderReference &&
		!isSameSSOProviderReference(
			stateProviderReference,
			requestProviderReference,
		)
	) {
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_state",
				error_description: "sso_provider_reference_mismatch",
			}),
		);
	}
	const providerReference =
		stateProviderReference ??
		requestProviderReference ??
		(await computeSSOProviderReference(provider));
	if (!(await isCurrentSSOProviderReference(provider, providerReference))) {
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_state",
				error_description: "sso_provider_changed_during_authentication",
			}),
		);
	}

	// 13. Audience restriction validation
	validateAudience(ctx, {
		extract: extract as SAMLAssertionExtract,
		expectedAudience: parsedSamlConfig.audience || sp.entityMeta.getEntityID(),
		providerId,
		redirectUrl: samlErrorRedirectUrl,
	});

	// 14. Replay protection
	// Reserve the assertion id atomically: the first caller writes the tombstone
	// and proceeds, every later caller (including a concurrent submission) finds
	// the row already present and is rejected. The deterministic primary key is
	// the gate, so no separate find/expiry check is needed. The tombstone must
	// outlive the last moment this assertion could be accepted, which the bearer
	// NotOnOrAfter always bounds (SAML Profiles §4.1.4.5).
	const issuer = idp.entityMeta.getEntityID();
	const assertionId =
		typeof samlExtract.assertionID === "string"
			? samlExtract.assertionID.trim()
			: "";

	if (!assertionId) {
		ctx.context.logger.error(
			"SAML assertion rejected: missing assertion ID for replay protection",
			{ issuer, providerId },
		);
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "invalid_saml_response",
				error_description: "SAML assertion is missing an ID",
			}),
		);
	}

	const conditions = (
		Array.isArray(samlExtract.conditions)
			? samlExtract.conditions[0]
			: samlExtract.conditions
	) as SAMLConditions | undefined;
	const acceptedUntil = conditions?.notOnOrAfter
		? Math.min(bearerNotOnOrAfter, new Date(conditions.notOnOrAfter).getTime())
		: bearerNotOnOrAfter;
	const expiresAt = acceptedUntil + clockSkew;

	const reserved = await ctx.context.internalAdapter.reserveVerificationValue({
		identifier: `${constants.USED_ASSERTION_KEY_PREFIX}${assertionId}`,
		value: JSON.stringify({
			assertionId,
			issuer,
			providerId,
			usedAt: Date.now(),
			expiresAt,
		}),
		expiresAt: new Date(expiresAt),
	});

	if (!reserved) {
		ctx.context.logger.error(
			"SAML assertion replay detected: assertion ID already used",
			{ assertionId, issuer, providerId },
		);
		throw ctx.redirect(
			buildSAMLRedirectUrl(samlErrorRedirectUrl, {
				error: "replay_detected",
				error_description: "SAML assertion has already been used",
			}),
		);
	}

	// 15. User attribute extraction
	const attributes = extract.attributes || {};
	const providerAttributes: Record<string, string | readonly string[]> = {};
	for (const [name, value] of Object.entries(attributes)) {
		if (typeof value === "string") {
			providerAttributes[name] = value;
		} else if (
			Array.isArray(value) &&
			value.every((entry) => typeof entry === "string")
		) {
			providerAttributes[name] = value;
		}
	}
	const mapping = parsedSamlConfig.mapping ?? {};
	const nameIDFormat = getSAMLNameIDFormat(verifiedSamlContent, assertionId);

	// samlify >= 2.13 types attribute values as `string | string[]` to support
	// multi-valued attributes. The identity fields below are single-valued.
	const attr = (key: string): string | undefined => {
		const value = attributes[key];
		return Array.isArray(value) ? value[0] : value;
	};

	const userInfo = {
		...Object.fromEntries(
			Object.entries(mapping.extraFields || {}).map(([key, value]) => [
				key,
				attributes[value as string],
			]),
		),
		id: extract.nameID,
		email: readSAMLEmail(attr, {
			mappedAttribute: mapping.email,
			nameID: extract.nameID,
			nameIDFormat,
		}),
		name:
			[
				attr(mapping.firstName || "givenName"),
				attr(mapping.lastName || "surname"),
			]
				.filter(Boolean)
				.join(" ") ||
			// Never the NameID: persistent and transient NameIDs are opaque (SAML Core §8.3.7, §8.3.8).
			attr(mapping.name || "displayName") ||
			undefined,
		emailVerified:
			options?.trustEmailVerified && mapping.emailVerified
				? (parseStringBoolean(attr(mapping.emailVerified)) ?? false)
				: false,
	};
	const providerUserAttributes = Object.fromEntries(
		Object.entries(userInfo).filter(([key]) => key !== "id"),
	);
	const missingUserInfo = (hasNameId: boolean, providerSentEmail = false) => {
		ctx.context.logger.error(
			providerSentEmail
				? "mapProfileToUser refused the email the SAML provider sent"
				: hasNameId
					? `SAML sign-in has no email. Send an email attribute, or a NameID with Format ${constants.SAML_EMAIL_NAME_ID_FORMAT}, from the IdP; set samlConfig.mapping.email; or return an email from mapProfileToUser.`
					: "SAML response has no NameID",
			{
				providerId,
				attributeNames: Object.keys(attributes),
				nameIDFormat,
			},
		);
		return new APIError("BAD_REQUEST", {
			code: "MISSING_USER_INFO",
			message:
				"Unable to extract user ID or email from SAML response. Map an email attribute, or create a placeholder with `mapProfileToUser`.",
		});
	};
	if (!userInfo.id) {
		throw missingUserInfo(false);
	}
	const accountKey = { issuer, accountId: userInfo.id };
	const mappedUser = await mapSSOProfile(
		options,
		{
			protocol: "saml",
			providerId,
			accountKey,
			providerUser: {
				email: userInfo.email,
				emailVerified: userInfo.emailVerified,
				name: userInfo.name,
				image:
					typeof providerUserAttributes.image === "string"
						? providerUserAttributes.image
						: undefined,
			},
			providerAttributes,
			nameID: userInfo.id,
			nameIDFormat,
		},
		ctx.context.logger,
	).catch((e) => {
		redirectOnCodedAPIError(e);
		throw e;
	});
	const email = mappedUser.email?.toLowerCase();
	if (!email) {
		throw missingUserInfo(true, Boolean(userInfo.email));
	}
	const providerUser = {
		...providerUserAttributes,
		email,
		name: mappedUser.name || email,
		image: mappedUser.image,
		emailVerified: mappedUser.emailVerified,
	};
	const mappedUserInfo = { ...providerUser, id: accountKey.accountId };

	// 16. Session creation
	// SSO provider ids are user-controlled and share the social-provider account
	// namespace, so trust must come solely from verified domain ownership, never
	// from a name match against the global `trustedProviders` list (enforced via
	// `trustProviderByName: false` below).
	const isTrustedProvider: boolean =
		"domainVerified" in provider &&
		!!(provider as { domainVerified?: boolean }).domainVerified &&
		validateEmailDomain(email, provider.domain);

	const callbackUrl = redirectCandidates.some(Boolean)
		? samlRedirectUrl
		: ctx.context.baseURL;

	let result: Awaited<ReturnType<typeof handleOAuthUserInfo>>;
	try {
		if (options?.resolveUser) {
			assertSSOUserResolutionNativeTransactionSupport(ctx.context.adapter);
			assertSSOUserResolutionSessionStorage(ctx.context.options);
			await assertSSOUserResolutionAsyncContextSupport();
		}
		result = await runWithTransaction(
			ctx.context.adapter,
			async () => {
				await lockSSOProviderForAccountLink(ctx, provider);
				const currentProvider = await findSAMLProvider(
					providerId,
					options,
					await getCurrentAdapter(ctx.context.adapter),
				);
				if (
					!currentProvider ||
					!(await isCurrentSSOProviderReference(
						currentProvider,
						providerReference,
					))
				) {
					throw new APIError("CONFLICT", {
						code: "SSO_PROVIDER_CHANGED",
						message:
							"SSO provider changed while account linking was in progress",
					});
				}
				const resolution = options?.resolveUser
					? await resolveSSOUser(
							options.resolveUser,
							{
								protocol: "saml",
								providerId: provider.providerId,
								accountKey,
								providerUser,
								providerAttributes,
								providerReference,
							},
							await getCurrentAdapter(ctx.context.adapter),
							ctx.context.logger,
						)
					: undefined;
				if (resolution?.action === "reject") {
					throw new APIError("FORBIDDEN", {
						code: resolution.code,
						...(resolution.message === undefined
							? {}
							: { message: resolution.message }),
					});
				}
				const authentication = await handleOAuthUserInfo(ctx, {
					userInfo: mappedUserInfo,
					account: {
						providerId,
						accountId: accountKey.accountId,
						accessToken: "",
						refreshToken: "",
					},
					callbackURL: callbackUrl,
					disableSignUp: options?.disableImplicitSignUp,
					source: {
						method: "sso-saml",
						sso: { providerId, profile: attributes },
					},
					isTrustedProvider,
					trustProviderByName: false,
					selectedUser:
						resolution?.action === "link"
							? {
									userId: resolution.userId,
									profile: resolution.profile,
								}
							: undefined,
					deferNonDatabaseWrites: !!options?.resolveUser,
					requireExactAccountBinding: !!options?.resolveUser,
				});
				return options?.resolveUser
					? requireSuccessfulSSOAuthentication(authentication)
					: authentication;
			},
			{
				onAfterCommitHookError() {
					ctx.context.logger.error(
						"Committed SSO authentication after-hook failed",
					);
				},
			},
		);
	} catch (e) {
		const failedAuthentication = getFailedSSOAuthenticationResult(e);
		if (failedAuthentication) {
			result = failedAuthentication;
		} else {
			redirectOnCodedAPIError(e);
			throw e;
		}
	}

	if (result.error) {
		throw ctx.redirect(
			buildSAMLRedirectUrl(callbackUrl, {
				error: result.error.split(" ").join("_"),
			}),
		);
	}

	const { session, user } = result.data!;

	// 17. Provision user
	if (
		options?.provisionUser &&
		(result.isRegister || options.provisionUserOnEveryLogin)
	) {
		await options.provisionUser({
			user: user as User & Record<string, any>,
			userInfo: mappedUserInfo,
			provider,
		});
	}

	// 18. Organization assignment
	await assignOrganizationFromProvider(ctx as any, {
		user,
		profile: {
			providerType: "saml",
			providerId,
			accountId: accountKey.accountId,
			email,
			emailVerified: providerUser.emailVerified,
			rawAttributes: attributes,
		},
		provider,
		provisioningOptions: options?.organizationProvisioning,
	});

	// 19. Set session cookie
	if ("accountCookie" in result && result.accountCookie) {
		await setAccountCookie(ctx, result.accountCookie);
	}
	await setSessionCookie(ctx, { session, user });

	// 20. SLO session record
	if (options?.saml?.enableSingleLogout && extract.nameID) {
		const rawSessionIndex = samlExtract.sessionIndex;
		// SAML Core §2.3.3 allows multiple <AuthnStatement> elements in one
		// assertion; samlify checks SessionNotOnOrAfter on every statement, and
		// we pick the first non-empty SessionIndex deterministically for SLO.
		const sessionIndex = Array.isArray(rawSessionIndex)
			? rawSessionIndex.find(
					(statement) =>
						typeof statement?.sessionIndex === "string" &&
						statement.sessionIndex.length > 0,
				)?.sessionIndex
			: rawSessionIndex?.sessionIndex;
		const samlSessionKey = `${constants.SAML_SESSION_KEY_PREFIX}${providerId}:${extract.nameID}`;
		const samlSessionData: SAMLSessionRecord = {
			sessionId: session.id,
			sessionToken: session.token,
			providerId,
			nameID: extract.nameID,
			sessionIndex,
		};
		await ctx.context.internalAdapter
			.createVerificationValue({
				identifier: samlSessionKey,
				value: JSON.stringify(samlSessionData),
				expiresAt: session.expiresAt,
			})
			.catch((e: unknown) =>
				ctx.context.logger.warn("Failed to create SAML session record", {
					error: e,
				}),
			);
		await ctx.context.internalAdapter
			.createVerificationValue({
				identifier: `${constants.SAML_SESSION_BY_ID_PREFIX}${session.id}`,
				value: samlSessionKey,
				expiresAt: session.expiresAt,
			})
			.catch((e: unknown) =>
				ctx.context.logger.warn(
					"Failed to create SAML session lookup record",
					e,
				),
			);
	}

	// 20. Return precomputed safe redirect URL
	return samlRedirectUrl;
}
