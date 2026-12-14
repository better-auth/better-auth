export * from "../oauth2/state";
export type { StateData } from "../state";
export {
	generateGenericState,
	getAuthStateVerificationIdentifier,
	parseGenericState,
} from "../state";
export * from "./hide-metadata";
export {
	getBaseURL,
	getHost,
	getHostFromSource,
	getOrigin,
	getProtocol,
	getProtocolFromSource,
	isDynamicBaseURLConfig,
	isRequestLike,
	matchesHostPattern,
	resolveBaseURL,
	resolveDynamicBaseURL,
	trimTrailingSlashes,
} from "./url";
