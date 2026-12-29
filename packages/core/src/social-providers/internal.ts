import * as z from "zod";
import type { socialProviders } from "./index";

type SocialProviderFactories = typeof socialProviders;

/**
 * Loads each built-in social provider on demand, so bundlers split every
 * provider into its own chunk and only configured providers are loaded.
 *
 * Keys and order match `socialProviders`.
 *
 * @internal
 */
export const socialProviderLoaders: {
	[K in keyof SocialProviderFactories]: () => Promise<
		SocialProviderFactories[K]
	>;
} = {
	apple: () => import("./apple").then((m) => m.apple),
	atlassian: () => import("./atlassian").then((m) => m.atlassian),
	cloudflare: () => import("./cloudflare").then((m) => m.cloudflare),
	cognito: () => import("./cognito").then((m) => m.cognito),
	discord: () => import("./discord").then((m) => m.discord),
	facebook: () => import("./facebook").then((m) => m.facebook),
	figma: () => import("./figma").then((m) => m.figma),
	github: () => import("./github").then((m) => m.github),
	microsoft: () => import("./microsoft-entra-id").then((m) => m.microsoft),
	google: () => import("./google").then((m) => m.google),
	huggingface: () => import("./huggingface").then((m) => m.huggingface),
	slack: () => import("./slack").then((m) => m.slack),
	spotify: () => import("./spotify").then((m) => m.spotify),
	twitch: () => import("./twitch").then((m) => m.twitch),
	twitter: () => import("./twitter").then((m) => m.twitter),
	dropbox: () => import("./dropbox").then((m) => m.dropbox),
	kick: () => import("./kick").then((m) => m.kick),
	linear: () => import("./linear").then((m) => m.linear),
	linkedin: () => import("./linkedin").then((m) => m.linkedin),
	gitlab: () => import("./gitlab").then((m) => m.gitlab),
	tiktok: () => import("./tiktok").then((m) => m.tiktok),
	reddit: () => import("./reddit").then((m) => m.reddit),
	roblox: () => import("./roblox").then((m) => m.roblox),
	salesforce: () => import("./salesforce").then((m) => m.salesforce),
	vk: () => import("./vk").then((m) => m.vk),
	zoom: () => import("./zoom").then((m) => m.zoom),
	notion: () => import("./notion").then((m) => m.notion),
	kakao: () => import("./kakao").then((m) => m.kakao),
	naver: () => import("./naver").then((m) => m.naver),
	line: () => import("./line").then((m) => m.line),
	paybin: () => import("./paybin").then((m) => m.paybin),
	paypal: () => import("./paypal").then((m) => m.paypal),
	polar: () => import("./polar").then((m) => m.polar),
	railway: () => import("./railway").then((m) => m.railway),
	vercel: () => import("./vercel").then((m) => m.vercel),
	wechat: () => import("./wechat").then((m) => m.wechat),
};

export const socialProviderList = Object.keys(socialProviderLoaders) as [
	"github",
	...(keyof SocialProviderFactories)[],
];

export const SocialProviderListEnum = z
	.enum(socialProviderList)
	.or(z.string()) as z.ZodType<SocialProviderList[number] | (string & {})>;

export type SocialProviderList = typeof socialProviderList;
