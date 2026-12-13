import type { AuthEndpointContext } from "../context/endpoint-context";
import { __getCurrentEndpointContext } from "../context/global";
import { getColorDepth } from "./color-depth";

export const TTY_COLORS = {
	reset: "\x1b[0m",
	bright: "\x1b[1m",
	dim: "\x1b[2m",
	undim: "\x1b[22m",
	underscore: "\x1b[4m",
	blink: "\x1b[5m",
	reverse: "\x1b[7m",
	hidden: "\x1b[8m",
	fg: {
		black: "\x1b[30m",
		red: "\x1b[31m",
		green: "\x1b[32m",
		yellow: "\x1b[33m",
		blue: "\x1b[34m",
		magenta: "\x1b[35m",
		cyan: "\x1b[36m",
		white: "\x1b[37m",
	},
	bg: {
		black: "\x1b[40m",
		red: "\x1b[41m",
		green: "\x1b[42m",
		yellow: "\x1b[43m",
		blue: "\x1b[44m",
		magenta: "\x1b[45m",
		cyan: "\x1b[46m",
		white: "\x1b[47m",
	},
} as const;

export type LogLevel = "debug" | "info" | "success" | "warn" | "error";

export const levels = ["debug", "info", "success", "warn", "error"] as const;

export function shouldPublishLog(
	currentLogLevel: LogLevel,
	logLevel: LogLevel,
): boolean {
	return levels.indexOf(logLevel) >= levels.indexOf(currentLogLevel);
}

export interface Logger {
	disabled?: boolean | undefined;
	disableColors?: boolean | undefined;
	level?: Exclude<LogLevel, "success"> | undefined;
	log?:
		| ((
				level: Exclude<LogLevel, "success">,
				message: string,
				...args: any[]
		  ) => void)
		| undefined;
}

export type LogHandlerParams =
	Parameters<NonNullable<Logger["log"]>> extends [LogLevel, ...infer Rest]
		? Rest
		: never;

const levelColors: Record<LogLevel, string> = {
	info: TTY_COLORS.fg.blue,
	success: TTY_COLORS.fg.green,
	warn: TTY_COLORS.fg.yellow,
	error: TTY_COLORS.fg.red,
	debug: TTY_COLORS.fg.magenta,
};

const CONTROL_CHAR_TEST_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const STACK_FRAME_LINE_RE = /^[ \t]+at /;
const CUSTOM_INSPECT_SYMBOL = Symbol.for("nodejs.util.inspect.custom");
const MAX_LOG_DEPTH = 8;
const MAX_LOG_NODES = 1_000;

const escapeLogString = (value: string): string => {
	if (!CONTROL_CHAR_TEST_RE.test(value)) {
		return value;
	}
	return value.replace(CONTROL_CHAR_GLOBAL_RE, (char) => {
		const code = char.charCodeAt(0);
		switch (code) {
			case 0x09:
				return "\\t";
			case 0x0a:
				return "\\n";
			case 0x0d:
				return "\\r";
			case 0x2028:
				return "\\u2028";
			case 0x2029:
				return "\\u2029";
			default:
				return `\\x${code.toString(16).padStart(2, "0")}`;
		}
	});
};

const formatLogMessageText = (message: unknown): string => {
	if (typeof message === "string") {
		return escapeLogString(message);
	}
	try {
		return escapeLogString(String(message));
	} catch {
		return "[Unserializable]";
	}
};

const isErrorLike = (value: object): value is Error => {
	if (value instanceof Error) {
		return true;
	}
	const tag = Object.prototype.toString.call(value);
	return tag === "[object Error]" || tag === "[object DOMException]";
};

const readSafeProperty = (
	target: object,
	key: string,
): { ok: true; value: unknown } | { ok: false } => {
	try {
		return {
			ok: true,
			value: (target as Record<string, unknown>)[key],
		};
	} catch {
		return { ok: false };
	}
};

const defineProp = (
	target: object,
	key: string,
	value: unknown,
	enumerable = true,
): void => {
	Object.defineProperty(target, key, {
		value,
		enumerable,
		writable: true,
		configurable: true,
	});
};

const sanitizeErrorStack = (
	rawName: string,
	rawMessage: string,
	rawStack: string,
): string => {
	const safeName = escapeLogString(rawName);
	const safeMessage = escapeLogString(rawMessage);
	const header = safeMessage ? `${safeName}: ${safeMessage}` : safeName;
	const rawHeader = rawMessage ? `${rawName}: ${rawMessage}` : rawName;

	let remainder: string;
	if (rawStack.startsWith(rawHeader)) {
		remainder = rawStack.slice(rawHeader.length);
		if (remainder.startsWith("\r\n")) {
			remainder = remainder.slice(2);
		} else if (remainder.startsWith("\n") || remainder.startsWith("\r")) {
			remainder = remainder.slice(1);
		} else if (remainder.length > 0) {
			return escapeLogString(rawStack);
		}
	} else {
		const frameIdx = rawStack.search(/(?:^|\r?\n)[ \t]+at /);
		if (frameIdx === -1) {
			return escapeLogString(rawStack);
		}
		const prefix = rawStack.slice(0, frameIdx);
		const lines = rawStack
			.slice(frameIdx)
			.replace(/^\r?\n/, "")
			.split(/\r?\n/);
		let out = prefix ? escapeLogString(prefix) : header;
		for (const line of lines) {
			out += STACK_FRAME_LINE_RE.test(line)
				? `\n    ${escapeLogString(line.trim())}`
				: `\\n${escapeLogString(line)}`;
		}
		return out;
	}

	if (!remainder) {
		return header;
	}
	const lines = remainder.split(/\r?\n/);
	let out = header;
	for (const line of lines) {
		out += STACK_FRAME_LINE_RE.test(line)
			? `\n    ${escapeLogString(line.trim())}`
			: `\\n${escapeLogString(line)}`;
	}
	return out;
};

const sanitizeLogError = (
	error: Error,
	depth: number,
	ancestors: WeakSet<object>,
	budget: { remaining: number },
): Error => {
	const proto = Object.getPrototypeOf(error);
	const safeProto =
		proto && typeof proto === "object" && !(CUSTOM_INSPECT_SYMBOL in proto)
			? proto
			: Error.prototype;
	const snapshot = Object.create(safeProto) as Error;

	const nameProp = readSafeProperty(error, "name");
	const rawName =
		nameProp.ok && typeof nameProp.value === "string"
			? nameProp.value
			: "Error";
	const messageProp = readSafeProperty(error, "message");
	const rawMessage =
		messageProp.ok && typeof messageProp.value === "string"
			? messageProp.value
			: "";

	defineProp(snapshot, "name", escapeLogString(rawName), false);
	defineProp(snapshot, "message", escapeLogString(rawMessage), false);

	const stackProp = readSafeProperty(error, "stack");
	if (stackProp.ok && typeof stackProp.value === "string") {
		defineProp(
			snapshot,
			"stack",
			sanitizeErrorStack(rawName, rawMessage, stackProp.value),
			false,
		);
	}

	if ("cause" in error) {
		const causeProp = readSafeProperty(error, "cause");
		if (causeProp.ok && causeProp.value !== undefined) {
			defineProp(
				snapshot,
				"cause",
				sanitizeLogValue(causeProp.value, depth + 1, ancestors, budget),
				false,
			);
		} else if (!causeProp.ok) {
			defineProp(snapshot, "cause", "[Unserializable]", false);
		}
	}

	if ("errors" in error) {
		const errorsProp = readSafeProperty(error, "errors");
		if (errorsProp.ok && Array.isArray(errorsProp.value)) {
			defineProp(
				snapshot,
				"errors",
				sanitizeLogValue(errorsProp.value, depth + 1, ancestors, budget),
				false,
			);
		}
	}

	for (const key of Object.keys(error)) {
		if (
			key === "name" ||
			key === "message" ||
			key === "stack" ||
			key === "cause" ||
			key === "errors"
		) {
			continue;
		}
		const prop = readSafeProperty(error, key);
		defineProp(
			snapshot,
			escapeLogString(key),
			prop.ok
				? sanitizeLogValue(prop.value, depth + 1, ancestors, budget)
				: "[Unserializable]",
		);
	}

	return snapshot;
};

const sanitizeLogValue = (
	value: unknown,
	depth: number,
	ancestors: WeakSet<object>,
	budget: { remaining: number },
): unknown => {
	if (typeof value === "string") {
		return escapeLogString(value);
	}
	if (typeof value === "symbol") {
		return value.description && CONTROL_CHAR_TEST_RE.test(value.description)
			? Symbol(escapeLogString(value.description))
			: value;
	}
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (value instanceof String) {
		return escapeLogString(value.valueOf());
	}
	if (ancestors.has(value)) {
		return "[Circular]";
	}
	if (--budget.remaining < 0) {
		return "[Truncated]";
	}
	if (depth >= MAX_LOG_DEPTH) {
		if (isErrorLike(value)) {
			const nameProp = readSafeProperty(value, "name");
			const msgProp = readSafeProperty(value, "message");
			const name = escapeLogString(
				nameProp.ok && typeof nameProp.value === "string"
					? nameProp.value
					: "Error",
			);
			const msg =
				msgProp.ok && typeof msgProp.value === "string"
					? escapeLogString(msgProp.value)
					: "";
			return msg ? `${name}: ${msg}` : name;
		}
		return Array.isArray(value) ? "[Array]" : "[Object]";
	}

	if (value instanceof RegExp) {
		return CONTROL_CHAR_TEST_RE.test(value.source)
			? escapeLogString(String(value))
			: value;
	}

	ancestors.add(value);
	try {
		if (isErrorLike(value)) {
			return sanitizeLogError(value, depth, ancestors, budget);
		}
		if (Array.isArray(value)) {
			return value.map((item) =>
				sanitizeLogValue(item, depth + 1, ancestors, budget),
			);
		}
		if (value instanceof Map) {
			const out = new Map<unknown, unknown>();
			for (const [k, v] of value.entries()) {
				out.set(
					sanitizeLogValue(k, depth + 1, ancestors, budget),
					sanitizeLogValue(v, depth + 1, ancestors, budget),
				);
			}
			return out;
		}
		if (value instanceof Set) {
			const out = new Set<unknown>();
			for (const item of value.values()) {
				out.add(sanitizeLogValue(item, depth + 1, ancestors, budget));
			}
			return out;
		}
		if (typeof Headers !== "undefined" && value instanceof Headers) {
			const out: Record<string, unknown> = {};
			value.forEach((headerVal, headerKey) => {
				defineProp(out, escapeLogString(headerKey), escapeLogString(headerVal));
			});
			return out;
		}

		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) {
			return value;
		}

		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			const prop = readSafeProperty(value, key);
			defineProp(
				out,
				escapeLogString(key),
				prop.ok
					? sanitizeLogValue(prop.value, depth + 1, ancestors, budget)
					: "[Unserializable]",
			);
		}
		return out;
	} finally {
		ancestors.delete(value);
	}
};

const sanitizeLogArgument = (arg: unknown): unknown => {
	try {
		return sanitizeLogValue(arg, 0, new WeakSet<object>(), {
			remaining: MAX_LOG_NODES,
		});
	} catch {
		return "[Unserializable]";
	}
};

const formatMessage = (
	level: LogLevel,
	message: string,
	colorsEnabled: boolean,
): string => {
	const timestamp = new Date().toISOString();

	if (colorsEnabled) {
		return `${TTY_COLORS.dim}${timestamp}${TTY_COLORS.reset} ${
			levelColors[level]
		}${level.toUpperCase()}${TTY_COLORS.reset} ${TTY_COLORS.bright}[Better Auth]:${
			TTY_COLORS.reset
		} ${message}`;
	}

	return `${timestamp} ${level.toUpperCase()} [Better Auth]: ${message}`;
};

const buildConsoleArgs = (
	formattedMessage: string,
	safeArgs: unknown[],
): [string, ...unknown[]] => {
	if (safeArgs.length === 0) {
		return [formattedMessage];
	}

	// WHATWG/Node console formatters treat argument 0 as a format string when
	// more arguments follow; Bun also treats any subsequent string followed by
	// another argument as a format string. The final argument can never consume
	// another argument.
	let lastFormatCandidateIndex = -1;
	for (let i = safeArgs.length - 2; i >= 0; i--) {
		const arg = safeArgs[i];
		if (typeof arg === "string" && arg.includes("%")) {
			lastFormatCandidateIndex = i + 1;
			break;
		}
	}
	if (lastFormatCandidateIndex === -1 && formattedMessage.includes("%")) {
		lastFormatCandidateIndex = 0;
	}
	if (lastFormatCandidateIndex === -1) {
		return [formattedMessage, ...safeArgs];
	}

	const allArgs: [string, ...unknown[]] = [formattedMessage, ...safeArgs];
	const specifiers: string[] = [];
	for (let i = 0; i <= lastFormatCandidateIndex; i++) {
		specifiers.push(typeof allArgs[i] === "string" ? "%s" : "%O");
	}
	return [specifiers.join(" "), ...allArgs];
};

export type InternalLogger = {
	[K in LogLevel]: (...params: LogHandlerParams) => void;
} & {
	get level(): LogLevel;
};

export const createLogger = (options?: Logger | undefined): InternalLogger => {
	const enabled = options?.disabled !== true;
	const logLevel = options?.level ?? "warn";

	const isDisableColorsSpecified = options?.disableColors !== undefined;
	const colorsEnabled = isDisableColorsSpecified
		? !options.disableColors
		: getColorDepth() !== 1;

	const LogFunc = (
		level: LogLevel,
		message: string,
		args: any[] = [],
	): void => {
		if (!enabled || !shouldPublishLog(logLevel, level)) {
			return;
		}

		if (options && typeof options.log === "function") {
			options.log(level === "success" ? "info" : level, message, ...args);
			return;
		}

		const formattedMessage = formatMessage(
			level,
			formatLogMessageText(message),
			colorsEnabled,
		);
		const safeArgs = args.map(sanitizeLogArgument);
		const consoleArgs = buildConsoleArgs(formattedMessage, safeArgs);

		if (level === "error") {
			console.error(...consoleArgs);
		} else if (level === "warn") {
			console.warn(...consoleArgs);
		} else {
			console.log(...consoleArgs);
		}
	};

	const logger = Object.fromEntries(
		levels.map((level) => [
			level,
			(...[message, ...args]: LogHandlerParams) =>
				LogFunc(level, message, args),
		]),
	) as Record<LogLevel, (...params: LogHandlerParams) => void>;

	return {
		...logger,
		get level() {
			return logLevel;
		},
	};
};

const defaultLogger = createLogger();

const getCurrentLogger = (): InternalLogger => {
	const currentLogger =
		__getCurrentEndpointContext<AuthEndpointContext>()?.context.logger;
	return currentLogger && currentLogger !== logger
		? currentLogger
		: defaultLogger;
};

export const logger: InternalLogger = {
	debug: (...params) => getCurrentLogger().debug(...params),
	info: (...params) => getCurrentLogger().info(...params),
	success: (...params) => getCurrentLogger().success(...params),
	warn: (...params) => getCurrentLogger().warn(...params),
	error: (...params) => getCurrentLogger().error(...params),
	get level() {
		return getCurrentLogger().level;
	},
};
