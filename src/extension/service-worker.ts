import { buildDNRRules, DNR_RULE_ID_START } from "./dnr-rules.ts";
import type { SiteRule } from "../shared/filter-core.ts";

const SITE_RULES_KEY = "xfilter.siteRules";
const MANAGED_RULE_ID_END = DNR_RULE_ID_START + 10_000;

async function readSiteRules(): Promise<SiteRule[]> {
  const stored = await chrome.storage.local.get(SITE_RULES_KEY);
  const value: unknown = stored[SITE_RULES_KEY];
  if (!Array.isArray(value)) return [];
  return value.filter(isSiteRule);
}

function isSiteRule(value: unknown): value is SiteRule {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SiteRule>;
  return (
    typeof candidate.host === "string" &&
    (candidate.action === "allow" || candidate.action === "block") &&
    (candidate.categoryId === undefined || typeof candidate.categoryId === "string")
  );
}

async function refreshDNRRules(): Promise<void> {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const managed = existing
    .filter((rule) => rule.id >= DNR_RULE_ID_START && rule.id < MANAGED_RULE_ID_END)
    .map((rule) => rule.id);
  const next = buildDNRRules(await readSiteRules());

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: managed,
    addRules: next,
  });
}

function reportRuleError(error: unknown): void {
  console.error("SafeSearch 4 could not update local URL rules.", error);
}

// Keep the read/build/update transaction serial across every event. Each
// queued refresh reads the browser's current rules and the latest storage,
// rather than removing IDs captured before a preceding refresh finished.
let refreshQueue: Promise<void> = Promise.resolve();

function scheduleDNRRefresh(): void {
  // Catch within the chain so a failed update does not block later refreshes.
  refreshQueue = refreshQueue.then(refreshDNRRules).catch(reportRuleError);
}

function reportOptionsPageError(error: unknown): void {
  console.error("SafeSearch 4 could not open settings.", error);
}

chrome.runtime.onInstalled.addListener(() => {
  scheduleDNRRefresh();
});

chrome.runtime.onStartup.addListener(() => {
  scheduleDNRRefresh();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && SITE_RULES_KEY in changes) {
    scheduleDNRRefresh();
  }
});

chrome.action.onClicked.addListener(() => {
  void chrome.runtime.openOptionsPage().catch(reportOptionsPageError);
});
