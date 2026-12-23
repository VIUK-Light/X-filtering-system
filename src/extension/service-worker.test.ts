import assert from "node:assert/strict";
import test from "node:test";
import { buildDNRRules, DNR_RULE_ID_START, type LocalDNRRule } from "./dnr-rules.ts";
import type { SiteRule } from "../shared/filter-core.ts";

const key = "xfilter.siteRules";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("service worker serializes dynamic rule refreshes and recovers from errors", async (t) => {
  const old: SiteRule = { host: "old.invalid", action: "allow" };
  const added: SiteRule = { host: "new.invalid", action: "block" };
  const unmanaged: LocalDNRRule = {
    id: 42, priority: 1, action: { type: "allow" },
    condition: { urlFilter: "||unmanaged.invalid^", resourceTypes: ["main_frame"] },
  };
  let stored = [old];
  let dynamic = [unmanaged, ...buildDNRRules(stored)];
  const pending: Array<(error?: Error) => void> = [];
  const errors: unknown[][] = [];
  let onChanged!: (changes: Record<string, unknown>, area: string) => void;
  let onInstalled!: () => void;
  let onStartup!: () => void;
  let active = 0;
  let maxActive = 0;

  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: { get: async () => ({ [key]: structuredClone(stored) }) },
        onChanged: { addListener: (fn: typeof onChanged) => { onChanged = fn; } },
      },
      runtime: {
        onInstalled: { addListener: (fn: typeof onInstalled) => { onInstalled = fn; } },
        onStartup: { addListener: (fn: typeof onStartup) => { onStartup = fn; } },
      },
      action: { onClicked: { addListener: () => {} } },
      declarativeNetRequest: {
        getDynamicRules: async () => structuredClone(dynamic),
        updateDynamicRules: ({
          removeRuleIds, addRules,
        }: { removeRuleIds: number[]; addRules: LocalDNRRule[] }) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          return new Promise<void>((resolve, reject) => {
            pending.push((error) => {
              active -= 1;
              if (error) { reject(error); return; }
              const next = dynamic.filter((r) => !removeRuleIds.includes(r.id));
              if (addRules.some((r) => next.some((existing) => existing.id === r.id))) {
                reject(new Error("duplicate rule id"));
                return;
              }
              dynamic = [...next, ...structuredClone(addRules)];
              resolve();
            });
          });
        },
      },
    },
  });
  t.after(() => {
    if (previousChrome) Object.defineProperty(globalThis, "chrome", previousChrome);
    else Reflect.deleteProperty(globalThis, "chrome");
  });
  await import("./service-worker.ts");

  const change = () => onChanged({ [key]: {} }, "local");
  const settle = async (error?: Error) => {
    const finish = pending.shift();
    if (!finish) assert.fail("expected a pending browser rule update");
    finish(error);
    await tick();
  };

  // The first refresh wants two rules but has not applied them yet. The second
  // refresh must not take a stale snapshot of the browser's one managed rule.
  stored = [old, added];
  change();
  await tick();
  stored = [];
  change();
  await tick();
  await settle();
  await settle();
  assert.deepEqual(dynamic, [unmanaged], "deleted site rules must not remain installed");
  assert.equal(maxActive, 1, "the browser must receive at most one refresh at a time");
  assert.equal(errors.length, 0);

  // A rejected browser update must not poison the queue. Both startup events
  // and storage changes go through the same queue and read the latest storage.
  stored = [old];
  onInstalled();
  await tick();
  stored = [added];
  onStartup();
  change();
  await tick();
  await settle(new Error("temporary browser error"));
  await settle();
  await settle();
  assert.deepEqual(dynamic, [unmanaged, ...buildDNRRules([added])]);
  assert.equal(dynamic[1].id, DNR_RULE_ID_START);
  assert.equal(maxActive, 1);
  assert.equal(errors.length, 1);

  onChanged({ [key]: {} }, "sync");
  onChanged({ unrelated: {} }, "local");
  await tick();
  assert.equal(pending.length, 0, "unrelated changes do not refresh the rules");
  assert.equal(active, 0);
});
