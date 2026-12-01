import assert from "node:assert/strict";
import { test } from "node:test";
import { clearSnapshotStorage } from "./snapshot-storage.mjs";
import {
  loadCalculatorCatalog,
  loadRegionPricing,
  resetDataLoaderCaches
} from "./data-loader.mjs";

function resetLoaderTestState() {
  resetDataLoaderCaches();
  clearSnapshotStorage();
}

test("loadCalculatorCatalog reads regions from manifest regions_detail only", async () => {
  resetLoaderTestState();
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    if (url.endsWith("/aro-rates-snapshot.json")) {
      return { ok: true, json: async () => ({ licenseUsdPerHourPer4Vcpus: 0.171 }) };
    }
    if (url.endsWith("/aro-instance-catalog.json")) {
      return { ok: true, json: async () => ({ instances: [{ name: "Standard_D4s_v5", worker: true }] }) };
    }
    if (url.endsWith("/snapshot-manifest.json")) {
      return {
        ok: true,
        json: async () => ({
          generated_at: "test-manifest-regions",
          regions_detail: [{ id: "eastus", displayName: "eastus" }],
          files: {
            rates: "aro-rates-snapshot.json",
            instance_catalog: "aro-instance-catalog.json",
            pricing: { eastus: "pricing/eastus.json" }
          }
        })
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  try {
    const loaded = await loadCalculatorCatalog("/experts/aro/cost-calculator/data");
    assert.deepEqual(loaded.regions.regions, [{ id: "eastus", displayName: "eastus" }]);
    assert.ok(
      requested.every((url) => !url.includes("aro-regions-snapshot")),
      "regions list must come from manifest, not a separate regions snapshot"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("loadRegionPricing resolves path from manifest files.pricing", async () => {
  resetLoaderTestState();
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    if (url.endsWith("/pricing/eastus.json")) {
      return { ok: true, json: async () => ({ region: "eastus", byInstanceType: {} }) };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  try {
    const pricing = await loadRegionPricing("eastus", {
      manifest: {
        generated_at: "test-pricing-path",
        files: { pricing: { eastus: "pricing/eastus.json" } }
      }
    });
    assert.equal(pricing.region, "eastus");
    assert.deepEqual(requested, ["/experts/aro/cost-calculator/data/pricing/eastus.json"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});