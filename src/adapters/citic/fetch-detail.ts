import { citicOverseasOfferSource } from "../../sources/citic.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { fetchImageCampaignDetail } from "../image-campaign-fetch.js";
import { parseCiticOverseasCampaign } from "./index.js";

const CAMPAIGN_PATH = /^\/h5\/youhui\/([0-9A-Za-z_]+)\/index\.html$/u;
export function assertCiticCampaignUrl(value: string): URL { const url = new URL(value); if (url.origin !== "https://creditcard.ecitic.com" || !CAMPAIGN_PATH.test(url.pathname) || url.search || url.hash || url.username || url.password) throw new Error("CITIC detail URL is outside the audited official pattern"); return url; }
function assertImageUrl(value: string, campaignUrl: string): URL { const sourceMatch = CAMPAIGN_PATH.exec(new URL(campaignUrl).pathname); const url = new URL(value); if (sourceMatch?.[1] === undefined || url.origin !== "https://main.citiccardcdn.citicbank.com" || !url.pathname.startsWith(`/h5/youhui/${sourceMatch[1]}/images/`) || !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) || url.hash || url.username || url.password) throw new Error("CITIC image URL is outside the audited campaign directory"); return url; }
export function assertCiticDetailMatchesCandidate(candidate: IcbcListCandidate, fetched: FetchedIcbcDetail): void { if (candidate.canonical_url !== fetched.snapshot.final_url || fetched.detail.page_title.trim().length === 0 || fetched.rule_evidence.length === 0) throw new Error("CITIC list and detail evidence do not match"); }
export async function fetchCiticCampaignDetail(sourceUrl: string, dependencies: { readonly fetcher: typeof fetch; readonly now: () => Date }): Promise<FetchedIcbcDetail> { return fetchImageCampaignDetail({ label: "CITIC", source_id: citicOverseasOfferSource.source_id, source_url: sourceUrl, assert_campaign_url: assertCiticCampaignUrl, assert_image_url: assertImageUrl, parse: parseCiticOverseasCampaign, parser_version: "citic-campaign-v1" }, dependencies); }
