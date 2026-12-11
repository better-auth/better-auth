import { format } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AuthEndpointContext } from "../context";
import { runWithEndpointContext } from "../context";
import { safeJSONParse } from "../utils/json";
import type { InternalLogger, LogLevel } from "./logger";
import { createLogger, logger, shouldPublishLog } from "./logger";

describe("shouldPublishLog", () => {
	const testCases: {
		currentLogLevel: LogLevel;
		logLevel: LogLevel;
		expected: boolean;
	}[] = [
		{ currentLogLevel: "debug", logLevel: "debug", expected: true },
		{ currentLogLevel: "debug", logLevel: "info", expected: true },
		{ currentLogLevel: "debug", logLevel: "warn", expected: true },
		{ currentLogLevel: "debug", logLevel: "error", expected: true },
		{ currentLogLevel: "info", logLevel: "debug", expected: false },
		{ currentLogLevel: "info", logLevel: "info", expected: true },
		{ currentLogLevel: "info", logLevel: "warn", expected: true },
		{ currentLogLevel: "info", logLevel: "error", expected: true },
		{ currentLogLevel: "warn", logLevel: "debug", expected: false },
		{ currentLogLevel: "warn", logLevel: "info", expected: false },
		{ currentLogLevel: "warn", logLevel: "warn", expected: true },
		{ currentLogLevel: "warn", logLevel: "error", expected: true },
		{ currentLogLevel: "error", logLevel: "debug", expected: false },
		{ currentLogLevel: "error", logLevel: "info", expected: false },
		{ currentLogLevel: "error", logLevel: "warn", expected: false },
		{ currentLogLevel: "error", logLevel: "error", expected: true },
	];

	testCases.forEach(({ currentLogLevel, logLevel, expected }) => {
		it(`should return "${expected}" when currentLogLevel is "${currentLogLevel}" and logLevel is "${logLevel}"`, () => {
			expect(shouldPublishLog(currentLogLevel, logLevel)).toBe(expected);
		});
	});
});

describe("logger", () => {
	const endpointContext = (logger: InternalLogger) =>
		({ context: { logger } }) as unknown as AuthEndpointContext;

	it("uses the default logger outside an auth context", () => {
		const defaultWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => defaultWarn.mockRestore());

		logger.warn("default warning");

		expect(defaultWarn).toHaveBeenCalledTimes(1);
	});

	it("delegates to the logger in the current auth context", async () => {
		const defaultWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => defaultWarn.mockRestore());
		const firstLog = vi.fn();
		const secondLog = vi.fn();
		const firstLogger = createLogger({ level: "info", log: firstLog });
		const secondLogger = createLogger({ level: "error", log: secondLog });

		await Promise.all([
			runWithEndpointContext(endpointContext(firstLogger), async () => {
				await Promise.resolve();
				expect(logger.level).toBe("info");
				logger.warn("first warning");
			}),
			runWithEndpointContext(endpointContext(secondLogger), async () => {
				await Promise.resolve();
				expect(logger.level).toBe("error");
				logger.warn("second warning");
			}),
		]);

		expect(firstLog).toHaveBeenCalledWith("warn", "first warning");
		expect(secondLog).not.toHaveBeenCalled();
		expect(defaultWarn).not.toHaveBeenCalled();
	});

	it("routes utility logs through the current auth context", async () => {
		const defaultError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		onTestFinished(() => defaultError.mockRestore());
		const log = vi.fn();
		const configuredLogger = createLogger({ log });

		await runWithEndpointContext(endpointContext(configuredLogger), () => {
			expect(safeJSONParse("{")).toBeNull();
		});

		expect(log).toHaveBeenCalledWith(
			"error",
			"Error parsing JSON",
			expect.objectContaining({ error: expect.any(SyntaxError) }),
		);
		expect(defaultError).not.toHaveBeenCalled();
	});

	it("honors disabled logging in the current auth context", async () => {
		const defaultWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => defaultWarn.mockRestore());
		const log = vi.fn();
		const configuredLogger = createLogger({ disabled: true, log });

		await runWithEndpointContext(endpointContext(configuredLogger), () => {
			logger.warn("hidden warning");
		});

		expect(log).not.toHaveBeenCalled();
		expect(defaultWarn).not.toHaveBeenCalled();
	});

	it("escapes control characters in default console sink messages and arguments", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		onTestFinished(() => errorSpy.mockRestore());

		const consoleLogger = createLogger({ level: "debug", disableColors: true });
		const cause = new Error("root\r\ncause\x1b[31m");
		const err = new TypeError("bad\ninput\x00\x7f\u009b[2J", { cause });
		err.stack = `TypeError: bad\ninput\x00\x7f\u009b[2J\n2026-01-01 INFO forged\n    at handler (app.ts:10:5)\n    at route\x1b[31m (router.ts:20:3)`;
		const originalErrMessage = err.message;
		const originalErrStack = err.stack;
		const originalCauseMessage = cause.message;
		const cyclic: Record<string, unknown> = {
			"k\n1": "val\r\n\x1b[32m\u0085\u2028",
		};
		cyclic.self = cyclic;
		const response = new Response("ok");

		consoleLogger.error(
			"line1\r\nline2\x00\x1b[31m\x7f\u009b[0m",
			"arg\n\x1b[1m",
			err,
			cyclic,
			new String("boxed\nstr"),
			response,
		);

		expect(errorSpy).toHaveBeenCalledTimes(1);
		const [
			formattedMessage,
			safeStrArg,
			safeErrArg,
			safeCyclicArg,
			safeBoxedStr,
			safeResponse,
		] = errorSpy.mock.calls[0]!;

		expect(formattedMessage).toContain(
			"line1\\r\\nline2\\x00\\x1b[31m\\x7f\\x9b[0m",
		);
		expect(formattedMessage).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		expect(safeStrArg).toBe("arg\\n\\x1b[1m");

		// Preserves Error prototype and readable stack frames while neutralizing forged lines
		expect(safeErrArg).toBeInstanceOf(TypeError);
		const safeErr = safeErrArg as TypeError & { cause?: Error };
		expect(safeErr).not.toBe(err);
		expect(safeErr.name).toBe("TypeError");
		expect(safeErr.message).toBe("bad\\ninput\\x00\\x7f\\x9b[2J");
		expect(safeErr.stack).toBe(
			"TypeError: bad\\ninput\\x00\\x7f\\x9b[2J\\n2026-01-01 INFO forged\n    at handler (app.ts:10:5)\n    at route\\x1b[31m (router.ts:20:3)",
		);
		expect(safeErr.cause).toBeInstanceOf(Error);
		expect(safeErr.cause?.message).toBe("root\\r\\ncause\\x1b[31m");
		// Original error objects are not mutated
		expect(err.message).toBe(originalErrMessage);
		expect(err.stack).toBe(originalErrStack);
		expect(cause.message).toBe(originalCauseMessage);

		expect(safeCyclicArg).toEqual({
			"k\\n1": "val\\r\\n\\x1b[32m\\x85\\u2028",
			self: "[Circular]",
		});
		expect(safeBoxedStr).toBe("boxed\\nstr");
		expect(safeResponse).toBe(response);
	});

	it("preserves logger ANSI prefix colors while escaping ESC in messages", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => warnSpy.mockRestore());

		const coloredLogger = createLogger({ level: "warn", disableColors: false });
		coloredLogger.warn("user\x1b[31mred\nforged");

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const [formattedMessage] = warnSpy.mock.calls[0] as [string];
		expect(formattedMessage.startsWith("\x1b[2m")).toBe(true);
		expect(formattedMessage).toContain("user\\x1b[31mred\\nforged");
		expect(formattedMessage).not.toContain("\n");
	});

	it("leaves custom log handlers untouched with original message and argument references", () => {
		const log = vi.fn();
		const customLogger = createLogger({ level: "debug", log });
		const err = new Error("raw\nmessage\x1b[31m");
		const payload = { nested: "raw\r\nvalue" };

		customLogger.error("raw\nmsg\x1b[0m", err, payload);

		expect(log).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith("error", "raw\nmsg\x1b[0m", err, payload);
		expect(log.mock.calls[0]?.[2]).toBe(err);
		expect(log.mock.calls[0]?.[3]).toBe(payload);
	});

	/**
	 * @see https://console.spec.whatwg.org/#formatter
	 */
	it("prevents printf format specifiers in messages and string args from consuming trailing arguments", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => {
			errorSpy.mockRestore();
			warnSpy.mockRestore();
		});

		const consoleLogger = createLogger({ level: "debug", disableColors: true });
		const err = new Error("failure");

		// Message contains printf specifiers alongside trailing arguments
		consoleLogger.error(
			"user %s %d %i %f %o %O %j %c %% 100% %",
			"trailing-value",
			err,
		);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		const errorCall = errorSpy.mock.calls[0]!;
		expect(errorCall[0]).toBe("%s");
		expect(errorCall[1]).toContain("user %s %d %i %f %o %O %j %c %% 100% %");
		expect(errorCall[2]).toBe("trailing-value");
		expect(errorCall[3]).toBeInstanceOf(Error);
		const renderedError = format(...errorCall);
		expect(renderedError).toContain("user %s %d %i %f %o %O %j %c %% 100% %");
		expect(renderedError).toContain("trailing-value");
		expect(renderedError).toContain("Error: failure");

		// Intermediate string argument contains printf specifiers before another argument
		consoleLogger.warn("request failed", "path %s %d", { ok: true });
		expect(warnSpy).toHaveBeenCalledTimes(1);
		const warnCall = warnSpy.mock.calls[0]!;
		expect(warnCall[0]).toBe("%s %s");
		expect(warnCall[1]).toContain("request failed");
		expect(warnCall[2]).toBe("path %s %d");
		expect(warnCall[3]).toEqual({ ok: true });
		const renderedWarn = format(...warnCall);
		expect(renderedWarn).toContain("request failed path %s %d");
		expect(renderedWarn).toContain("ok: true");

		// Single-argument call with % keeps single-argument shape (never formatted by console)
		warnSpy.mockClear();
		consoleLogger.warn("progress 100% %s %c %%");
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]).toHaveLength(1);
		expect(warnSpy.mock.calls[0]?.[0]).toContain("progress 100% %s %c %%");
	});
});
