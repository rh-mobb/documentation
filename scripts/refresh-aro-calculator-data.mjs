#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARO_SUPPORT_POLICY_URL, loadAroSupportCatalog } from "./lib/aro-support-catalog.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(REPO_ROOT, "static", "aro", "cost-calculator", "data");
const RUNTIME_DATA_BASE = "/experts/aro/cost-calculator/data";
const RATES_FILE = "aro-rates-snapshot.json";
const CATALOG_FILE = "aro-instance-catalog.json";
const PRICING_PAGE_URL = "https://azure.microsoft.com/en-us/pricing/details/openshift/";
const AZURE_PRICING_CALCULATOR_URL = "https://azure.microsoft.com/en-us/pricing/calculator/";
const RETAIL_API = "https://prices.azure.com/api/retail/prices";

const REGIONS = [
  "eastasia",
  "eastus",
  "eastus2",
  "westus2",
  "westeurope",
  "uksouth",
  "australiaeast"
];

const WORKER_DISK_SKU = "P10 LRS";
const CONTROL_PLANE_DISK_SKU = "P30 LRS";

/** Minimum SKUs that must price in every region for calculator sanity checks. */
const REQUIRED_SKUS = ["Standard_D4s_v5", "Standard_D8s_v5"];

const REQUEST_DELAY_MS = 400;
const SKU_BATCH_SIZE = 8;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchRetailPage(filter) {
  const items = [];
  let next = `${RETAIL_API}?$filter=${encodeURIComponent(filter)}`;

  while (next) {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const response = await fetch(next);
      if (response.status === 429 || response.status === 503) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, attempt * 2000);
        await delay(waitMs);
        if (attempt >= 8) {
          throw new Error(`Retail API ${response.status} after retries: ${filter}`);
        }
        continue;
      }
      if (!response.ok) {
        throw new Error(`Retail API ${response.status}: ${filter}`);
      }
      const body = await response.json();
      items.push(...(body.Items ?? []));
      next = body.NextPageLink ?? null;
      if (next) {
        await delay(REQUEST_DELAY_MS);
      }
      break;
    }
  }
  return items;
}

function isLinuxOnDemandVmRow(row) {
  const product = row.productName ?? "";
  const meter = row.meterName ?? "";
  if (row.priceType !== "Consumption" && row.type !== "Consumption") {
    return false;
  }
  if (/Windows/i.test(product) || /Windows/i.test(meter)) {
    return false;
  }
  if (/Spot/i.test(product) || /Spot/i.test(meter)) {
    return false;
  }
  if (/Low Priority/i.test(meter)) {
    return false;
  }
  if (row.unitOfMeasure !== "1 Hour") {
    return false;
  }
  if (!row.armSkuName?.startsWith("Standard_")) {
    return false;
  }
  return true;
}

/**
 * @param {import("./lib/aro-support-catalog.mjs").loadAroSupportCatalog extends () => Promise<infer R> ? R : never} catalog
 * @param {string} region
 */
function ingestVmRows(rows, bestBySku) {
  for (const row of rows) {
    if (!isLinuxOnDemandVmRow(row)) {
      continue;
    }
    const hourly = Number(row.retailPrice);
    if (!Number.isFinite(hourly)) {
      continue;
    }
    const existing = bestBySku.get(row.armSkuName);
    if (!existing || hourly < existing) {
      bestBySku.set(row.armSkuName, hourly);
    }
  }
}

async function fetchRegionLinuxVmPrices(catalog, region) {
  const names = catalog.instances.map((entry) => entry.name);
  const bestBySku = new Map();
  const base = `armRegionName eq '${region}' and priceType eq 'Consumption' and serviceFamily eq 'Compute'`;

  for (let offset = 0; offset < names.length; offset += SKU_BATCH_SIZE) {
    const batch = names.slice(offset, offset + SKU_BATCH_SIZE);
    const skuClause = batch.map((name) => `armSkuName eq '${name}'`).join(" or ");
    const filter = `${base} and (${skuClause})`;
    const items = await fetchRetailPage(filter);
    ingestVmRows(items, bestBySku);
    await delay(REQUEST_DELAY_MS);
  }
  return bestBySku;
}

function pickManagedDiskMonthly(items, skuName) {
  const candidates = items.filter((row) => {
    if (row.skuName !== skuName) {
      return false;
    }
    if (row.priceType !== "Consumption" && row.type !== "Consumption") {
      return false;
    }
    const meter = row.meterName ?? "";
    if (/Mount/i.test(meter)) {
      return false;
    }
    if (row.unitOfMeasure !== "1/Month") {
      return false;
    }
    const product = row.productName ?? "";
    return /Managed Disks/i.test(product) || /Premium SSD Managed Disks/i.test(product);
  });
  if (!candidates.length) {
    return null;
  }
  const monthly = Number(candidates[0].retailPrice);
  return Number.isFinite(monthly) ? monthly : null;
}

/**
 * @param {Awaited<ReturnType<typeof loadAroSupportCatalog>>} catalog
 * @param {string} region
 */
async function buildRegionPricing(catalog, region) {
  const hourlyBySku = await fetchRegionLinuxVmPrices(catalog, region);
  const specByName = new Map(catalog.instances.map((entry) => [entry.name, entry]));

  const byInstanceType = {};
  const missing = [];

  for (const name of catalog.instances.map((entry) => entry.name)) {
    const hourly = hourlyBySku.get(name);
    if (hourly == null) {
      missing.push(name);
      continue;
    }
    const spec = specByName.get(name);
    byInstanceType[name] = {
      onDemandHourly: hourly,
      vcpus: spec.vcpus,
      memoryGiB: spec.memoryGiB
    };
  }

  for (const required of REQUIRED_SKUS) {
    if (!byInstanceType[required]) {
      throw new Error(`Missing required retail price for ${required} in ${region}`);
    }
  }

  const p10Filter = `armRegionName eq '${region}' and serviceName eq 'Storage' and skuName eq '${WORKER_DISK_SKU}' and priceType eq 'Consumption'`;
  const p30Filter = `armRegionName eq '${region}' and serviceName eq 'Storage' and skuName eq '${CONTROL_PLANE_DISK_SKU}' and priceType eq 'Consumption'`;
  const p10Items = await fetchRetailPage(p10Filter);
  const p30Items = await fetchRetailPage(p30Filter);
  const p10Monthly = pickManagedDiskMonthly(p10Items, WORKER_DISK_SKU);
  const p30Monthly = pickManagedDiskMonthly(p30Items, CONTROL_PLANE_DISK_SKU);
  if (p10Monthly == null || p30Monthly == null) {
    throw new Error(`Missing disk price in ${region}`);
  }

  return {
    region,
    byInstanceType,
    disks: {
      [WORKER_DISK_SKU]: { monthly: p10Monthly },
      [CONTROL_PLANE_DISK_SKU]: { monthly: p30Monthly }
    },
    pricesMeta: {
      catalogInstances: catalog.instances.length,
      pricedInstances: Object.keys(byInstanceType).length,
      missingInstances: missing
    }
  };
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function main() {
  const generatedAt = new Date().toISOString();
  await mkdir(path.join(DATA_DIR, "pricing"), { recursive: true });

  process.stdout.write("loading ARO support policy catalog\n");
  const catalog = await loadAroSupportCatalog();
  catalog.generated_at = generatedAt;

  const rates = {
    generated_at: generatedAt,
    licenseUsdPerHourPer4Vcpus: 0.171,
    hcpClusterManagementUsdPerHour: 0.25,
    workerDiskSku: WORKER_DISK_SKU,
    controlPlaneDiskSku: CONTROL_PLANE_DISK_SKU,
    controlPlaneNodeCount: 3,
    hoursPerMonth: 730,
    sources: {
      pricingPage: PRICING_PAGE_URL,
      pricingCalculator: AZURE_PRICING_CALCULATOR_URL,
      supportPolicy: catalog.source,
      hcpFeeNote:
        "The pricing page renders cluster management as blank; $0.25 per cluster per hour is confirmed in the Azure Pricing Calculator export."
    }
  };

  const regionsDetail = REGIONS.map((id) => ({ id, displayName: id }));

  const regionPricingSummary = [];
  const pricingFiles = {};

  for (const region of REGIONS) {
    await delay(REQUEST_DELAY_MS);
    const pricing = await buildRegionPricing(catalog, region);
    pricing.generated_at = generatedAt;
    const fileName = `${region}.json`;
    const relativePricingPath = `pricing/${fileName}`;
    await writeJson(path.join(DATA_DIR, "pricing", fileName), pricing);
    pricingFiles[region] = relativePricingPath;
    regionPricingSummary.push({
      id: region,
      file: fileName,
      pricedInstances: pricing.pricesMeta.pricedInstances,
      missingInstances: pricing.pricesMeta.missingInstances.length
    });
    process.stdout.write(
      `pricing ${region}: ${pricing.pricesMeta.pricedInstances}/${pricing.pricesMeta.catalogInstances}\n`
    );
  }

  const manifest = {
    version: 1,
    generated_at: generatedAt,
    runtime_base_path: RUNTIME_DATA_BASE,
    sources: {
      retailApi: RETAIL_API,
      pricingPage: PRICING_PAGE_URL,
      pricingCalculator: AZURE_PRICING_CALCULATOR_URL,
      supportPolicy: ARO_SUPPORT_POLICY_URL
    },
    catalogInstances: catalog.instances.length,
    region_codes: REGIONS,
    regions_detail: regionsDetail,
    region_pricing: regionPricingSummary,
    files: {
      rates: RATES_FILE,
      instance_catalog: CATALOG_FILE,
      pricing: pricingFiles
    }
  };

  await writeJson(path.join(DATA_DIR, RATES_FILE), rates);
  await writeJson(path.join(DATA_DIR, CATALOG_FILE), catalog);
  await writeJson(path.join(DATA_DIR, "snapshot-manifest.json"), manifest);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});