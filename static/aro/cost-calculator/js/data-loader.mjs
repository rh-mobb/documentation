import {
  readCachedRegionPricing,
  readCachedSnapshotCore,
  writeCachedRegionPricing,
  writeCachedSnapshotCore
} from "./snapshot-storage.mjs";

export const DATA_BASE = "/experts/aro/cost-calculator/data";

const regionPricingCache = new Map();

export function resetDataLoaderCaches() {
  regionPricingCache.clear();
}

export async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load ${url}: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function requireManifestFile(manifest, key) {
  const name = manifest?.files?.[key];
  if (typeof name !== "string" || !name.length) {
    throw new Error(`snapshot-manifest.json is missing files.${key}`);
  }
  return name;
}

function pricingPathForRegion(manifest, regionId) {
  const relative = manifest?.files?.pricing?.[regionId];
  if (typeof relative === "string" && relative.length > 0) {
    return relative;
  }
  return `pricing/${regionId}.json`;
}

/**
 * Load rates, catalog, and region list. Does not fetch per-region pricing files (Akamai-safe).
 */
export async function loadCalculatorCatalog(baseUrl = DATA_BASE) {
  const normalizedBaseUrl = baseUrl.replace(/\/$/, "");
  const manifest = await loadJson(`${normalizedBaseUrl}/snapshot-manifest.json`);
  const snapshotVersion = manifest?.generated_at;

  const cached = readCachedSnapshotCore(snapshotVersion);
  if (cached) {
    return {
      rates: cached.rates,
      regions: cached.regions,
      catalog: cached.catalog,
      manifest: { ...cached.manifest, ...manifest }
    };
  }

  const regionsDetail = manifest?.regions_detail;
  if (!Array.isArray(regionsDetail) || regionsDetail.length === 0) {
    throw new Error("snapshot-manifest.json is missing regions_detail");
  }

  const [rates, catalog] = await Promise.all([
    loadJson(`${normalizedBaseUrl}/${requireManifestFile(manifest, "rates")}`),
    loadJson(`${normalizedBaseUrl}/${requireManifestFile(manifest, "instance_catalog")}`)
  ]);

  if (!Array.isArray(catalog?.instances) || catalog.instances.length === 0) {
    throw new Error("ARO instance catalog is empty or invalid");
  }

  const regions = {
    generated_at: manifest.generated_at,
    regions: regionsDetail
  };

  const snapshot = { rates, regions, catalog, manifest };
  writeCachedSnapshotCore(snapshot);
  return snapshot;
}

/**
 * Load pricing for one region (cached). Load one region at a time when the user changes region.
 */
export async function loadRegionPricing(regionId, { baseUrl = DATA_BASE, manifest } = {}) {
  const normalizedBaseUrl = baseUrl.replace(/\/$/, "");
  const manifestPayload =
    manifest?.generated_at ? manifest : await loadJson(`${normalizedBaseUrl}/snapshot-manifest.json`);
  const snapshotVersion = manifestPayload.generated_at;

  const memoryCached = regionPricingCache.get(regionId);
  if (memoryCached) {
    return memoryCached;
  }
  const sessionCached = readCachedRegionPricing(regionId, snapshotVersion);
  if (sessionCached) {
    regionPricingCache.set(regionId, sessionCached);
    return sessionCached;
  }

  const payload = await loadJson(`${normalizedBaseUrl}/${pricingPathForRegion(manifestPayload, regionId)}`);
  regionPricingCache.set(regionId, payload);
  writeCachedRegionPricing(regionId, snapshotVersion, payload);
  return payload;
}