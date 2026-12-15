export const HOURS_PER_MONTH = 730;
export const CONTROL_PLANE_NODE_COUNT = 3;
export const MAX_WORKER_NODES = 250;
export const MIN_WORKERS_HCP = 2;
export const MIN_WORKERS_STANDARD = 3;
export const DEFAULT_WORKER_INSTANCE_TYPE = "Standard_D4s_v5";
export const DEFAULT_MACHINE_POOL_COUNT = 9;

/**
 * @typedef {{
 *   id?: string,
 *   name?: string,
 *   autoName?: boolean,
 *   instanceType: string,
 *   count: number
 * }} MachinePool
 */

export const AUTO_POOL_NAME_PATTERN = /^pool (\d+)$/i;

export function isAutoPoolName(name) {
  return AUTO_POOL_NAME_PATTERN.test((name ?? "").trim());
}

/**
 * @param {MachinePool[]} pools
 */
export function renumberAutoPoolNames(pools) {
  let index = 1;
  return pools.map((pool) => {
    if (pool.autoName) {
      return { ...pool, name: `pool ${index++}` };
    }
    return pool;
  });
}

/**
 * @param {MachinePool[]} pools
 */
export function nextAutoPoolName(pools) {
  const used = new Set();
  for (const pool of pools ?? []) {
    if (!pool.autoName) {
      continue;
    }
    const match = AUTO_POOL_NAME_PATTERN.exec((pool.name ?? "").trim());
    if (match) {
      used.add(Number(match[1]));
    }
  }
  let candidate = 1;
  while (used.has(candidate)) {
    candidate += 1;
  }
  return `pool ${candidate}`;
}

/**
 * @param {MachinePool} pool
 * @param {string} name
 */
export function applyPoolName(pool, name) {
  const trimmed = (name ?? "").trim();
  return {
    ...pool,
    name: trimmed || pool.name,
    autoName: isAutoPoolName(trimmed)
  };
}

/**
 * Recommended control plane SKU for ARO (standard architecture) from worker count.
 * @param {number} workerCount
 */
export function recommendControlPlaneInstanceType(workerCount) {
  const count = Number(workerCount) || 0;
  if (count > 100) {
    return "Standard_D32s_v5";
  }
  return "Standard_D8s_v5";
}

export function resolveControlPlaneInstanceType(workerCount, advancedMode, manualInstanceType) {
  if (advancedMode && manualInstanceType) {
    return manualInstanceType;
  }
  return recommendControlPlaneInstanceType(workerCount);
}

/**
 * @typedef {"hourly" | "monthly" | "yearly"} PriceUnit
 */

export function scaleMonthlyAmount(monthlyUsd, unit) {
  if (unit === "monthly") {
    return monthlyUsd;
  }
  if (unit === "yearly") {
    return monthlyUsd * 12;
  }
  return monthlyUsd / HOURS_PER_MONTH;
}

export function scaleHourlyAmount(hourlyUsd, unit) {
  if (unit === "hourly") {
    return hourlyUsd;
  }
  if (unit === "monthly") {
    return hourlyUsd * HOURS_PER_MONTH;
  }
  return hourlyUsd * HOURS_PER_MONTH * 12;
}

/**
 * @param {MachinePool[]} pools
 */
export function totalWorkerCount(pools) {
  return (pools ?? []).reduce((sum, pool) => sum + (Number(pool.count) || 0), 0);
}

/**
 * @param {MachinePool[]} pools
 */
export function totalWorkerVcpus(pools, regionPricing) {
  let total = 0;
  for (const pool of pools ?? []) {
    const sku = regionPricing?.byInstanceType?.[pool.instanceType];
    if (!sku) {
      continue;
    }
    total += (Number(pool.count) || 0) * sku.vcpus;
  }
  return total;
}

/**
 * @param {{
 *   hcp: boolean,
 *   machinePools: MachinePool[]
 * }} input
 * @returns {string[]}
 */
/**
 * @param {{ machinePools?: MachinePool[] }} input
 * @returns {string[]}
 */
export function validateMachinePoolStructure(input) {
  const errors = [];
  const pools = input.machinePools ?? [];
  if (!pools.length) {
    errors.push("Add at least one machine pool.");
    return errors;
  }
  pools.forEach((pool, index) => {
    const count = Number(pool.count);
    if (!pool.instanceType) {
      errors.push(`Machine pool ${index + 1}: choose a VM size.`);
    }
    if (!Number.isFinite(count) || count < 1) {
      errors.push(`Machine pool ${index + 1}: node count must be at least 1.`);
    }
  });
  const total = totalWorkerCount(pools);
  if (total > MAX_WORKER_NODES) {
    errors.push(`Cluster total cannot exceed ${MAX_WORKER_NODES} workers.`);
  }
  return errors;
}

export function validateMachinePools(input) {
  const errors = validateMachinePoolStructure(input);
  if (errors.length) {
    return errors;
  }
  const total = totalWorkerCount(input.machinePools);
  const min = input.hcp ? MIN_WORKERS_HCP : MIN_WORKERS_STANDARD;
  if (total < min) {
    errors.push(
      `Cluster total is ${total} workers; minimum is ${min} for ${input.hcp ? "ARO (HCP)" : "ARO (standard architecture)"}.`
    );
  }
  return errors;
}

/** Validation for side-by-side comparison (structure only). */
export function validateComparisonInput(input) {
  return validateMachinePoolStructure(input);
}

/**
 * @param {{ machinePools?: MachinePool[] }} input
 */
export function comparisonArchitectureWarnings(input) {
  const warnings = [];
  const total = totalWorkerCount(input.machinePools ?? []);
  if (total < MIN_WORKERS_HCP) {
    warnings.push(`ARO (HCP) requires at least ${MIN_WORKERS_HCP} workers.`);
  }
  if (total < MIN_WORKERS_STANDARD) {
    warnings.push(`ARO (standard architecture) requires at least ${MIN_WORKERS_STANDARD} workers.`);
  }
  return warnings;
}

const HCP_ONLY_LINE_IDS = new Set(["hcp-management"]);
const STANDARD_ONLY_LINE_IDS = new Set(["control-plane-vms", "control-plane-disks"]);

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   standard: number | null,
 *   hcp: number | null,
 *   standardNa: boolean,
 *   hcpNa: boolean
 * }} ComparisonRow
 */

/**
 * @param {{
 *   machinePools: MachinePool[],
 *   controlPlaneInstanceType: string
 * }} input
 * @param {PriceUnit} unit
 */
export function calculateAroComparison(rates, regionPricing, input, unit = "monthly") {
  const totalWorkers = totalWorkerCount(input.machinePools);
  const hcpEstimate =
    totalWorkers >= MIN_WORKERS_HCP
      ? calculateAroEstimate(rates, regionPricing, { ...input, hcp: true }, unit)
      : null;
  const standardEstimate =
    totalWorkers >= MIN_WORKERS_STANDARD
      ? calculateAroEstimate(rates, regionPricing, { ...input, hcp: false }, unit)
      : null;

  const rowMap = new Map();
  const order = [];

  const ingest = (lines, arch) => {
    for (const line of lines ?? []) {
      if (!rowMap.has(line.id)) {
        rowMap.set(line.id, {
          id: line.id,
          label: line.label,
          standard: null,
          hcp: null,
          standardNa: HCP_ONLY_LINE_IDS.has(line.id),
          hcpNa: STANDARD_ONLY_LINE_IDS.has(line.id)
        });
        order.push(line.id);
      }
      const row = rowMap.get(line.id);
      row.label = line.label;
      row[arch] = line.amount;
    }
  };

  ingest(hcpEstimate?.lines, "hcp");
  ingest(standardEstimate?.lines, "standard");

  for (const row of rowMap.values()) {
    if (row.hcpNa) {
      row.hcp = null;
    } else if (row.hcp == null) {
      row.hcp = 0;
    }
    if (row.standardNa) {
      row.standard = null;
    } else if (row.standard == null) {
      row.standard = 0;
    }
  }

  return {
    unit,
    rows: order.map((id) => rowMap.get(id)),
    totals: {
      hcp: hcpEstimate ? hcpEstimate.total : null,
      standard: standardEstimate ? standardEstimate.total : null
    },
    totalWorkers
  };
}

/** @deprecated alias */
export function validateWorkerCount(input) {
  return validateMachinePools({
    hcp: input.hcp,
    machinePools: [{ instanceType: input.workerInstanceType ?? DEFAULT_WORKER_INSTANCE_TYPE, count: input.workerCount }]
  });
}

/**
 * @param {{
 *   licenseUsdPerHourPer4Vcpus: number,
 *   hcpClusterManagementUsdPerHour: number,
 *   workerDiskSku: string,
 *   controlPlaneDiskSku: string,
 * }} rates
 * @param {{
 *   byInstanceType: Record<string, { onDemandHourly: number, vcpus: number }>,
 *   disks: Record<string, { monthly: number }>
 * }} regionPricing
 * @param {{
 *   hcp: boolean,
 *   machinePools: MachinePool[],
 *   controlPlaneInstanceType: string
 * }} input
 * @param {PriceUnit} unit
 */
export function calculateAroEstimate(rates, regionPricing, input, unit = "monthly") {
  const pools = input.machinePools ?? [];
  const workerDisk = regionPricing.disks[rates.workerDiskSku];
  const controlDisk = regionPricing.disks[rates.controlPlaneDiskSku];
  if (!workerDisk || !controlDisk) {
    throw new Error("Missing disk pricing in region snapshot");
  }

  const lines = [];

  for (let index = 0; index < pools.length; index += 1) {
    const pool = pools[index];
    const workerSku = regionPricing.byInstanceType[pool.instanceType];
    if (!workerSku) {
      throw new Error(`Missing pricing for ${pool.instanceType} in machine pool ${index + 1}`);
    }
    const count = Number(pool.count) || 0;
    const poolLabel = (pool.name?.trim() || `pool ${index + 1}`).replace(/\s+/g, " ");
    const workerVmHourly = count * workerSku.onDemandHourly;
    const workerDiskMonthly = count * workerDisk.monthly;
    lines.push({
      id: `pool-${index}-vms`,
      label: `${poolLabel}: worker VMs (${count} × ${pool.instanceType})`,
      amount: scaleHourlyAmount(workerVmHourly, unit)
    });
    lines.push({
      id: `pool-${index}-disks`,
      label: `${poolLabel}: Premium SSD (${count} × ${rates.workerDiskSku})`,
      amount: scaleMonthlyAmount(workerDiskMonthly, unit)
    });
  }

  const licenseVcpus = totalWorkerVcpus(pools, regionPricing);
  const licenseHourly = (licenseVcpus * rates.licenseUsdPerHourPer4Vcpus) / 4;
  lines.push({
    id: "openshift-license",
    label: `OpenShift license (${licenseVcpus} worker vCPUs)`,
    amount: scaleHourlyAmount(licenseHourly, unit)
  });

  if (input.hcp) {
    lines.push({
      id: "hcp-management",
      label: "Cluster management (hosted control plane)",
      amount: scaleHourlyAmount(rates.hcpClusterManagementUsdPerHour, unit)
    });
  } else {
    const controlSku = regionPricing.byInstanceType[input.controlPlaneInstanceType];
    if (!controlSku) {
      throw new Error(`Missing control plane pricing for ${input.controlPlaneInstanceType}`);
    }
    const cpVmHourly = CONTROL_PLANE_NODE_COUNT * controlSku.onDemandHourly;
    const cpDiskMonthly = CONTROL_PLANE_NODE_COUNT * controlDisk.monthly;
    lines.push({
      id: "control-plane-vms",
      label: `Control plane VMs (${CONTROL_PLANE_NODE_COUNT} × ${input.controlPlaneInstanceType})`,
      amount: scaleHourlyAmount(cpVmHourly, unit)
    });
    lines.push({
      id: "control-plane-disks",
      label: `Control plane Premium SSD (${CONTROL_PLANE_NODE_COUNT} × ${rates.controlPlaneDiskSku})`,
      amount: scaleMonthlyAmount(cpDiskMonthly, unit)
    });
  }

  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  return {
    architecture: input.hcp ? "ARO (HCP)" : "ARO (standard architecture)",
    unit,
    lines,
    total: roundMoney(total),
    totalWorkers: totalWorkerCount(pools)
  };
}

export function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

export function createDefaultMachinePool(id = "pool-1") {
  return {
    id,
    name: "pool 1",
    autoName: true,
    instanceType: DEFAULT_WORKER_INSTANCE_TYPE,
    count: DEFAULT_MACHINE_POOL_COUNT
  };
}