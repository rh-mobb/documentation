import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyPoolName,
  calculateAroComparison,
  calculateAroEstimate,
  createDefaultMachinePool,
  nextAutoPoolName,
  recommendControlPlaneInstanceType,
  renumberAutoPoolNames,
  resolveControlPlaneInstanceType,
  roundMoney,
  totalWorkerCount,
  totalWorkerVcpus,
  validateMachinePools
} from "./cost-engine.mjs";

const rates = {
  licenseUsdPerHourPer4Vcpus: 0.171,
  hcpClusterManagementUsdPerHour: 0.25,
  workerDiskSku: "P10 LRS",
  controlPlaneDiskSku: "P30 LRS"
};

const pricing = {
  byInstanceType: {
    "Standard_D4s_v5": { onDemandHourly: 0.24, vcpus: 4, memoryGiB: 16 },
    "Standard_D8s_v5": { onDemandHourly: 0.48, vcpus: 8, memoryGiB: 32 },
    "Standard_D16s_v5": { onDemandHourly: 0.96, vcpus: 16, memoryGiB: 64 }
  },
  disks: {
    "P10 LRS": { monthly: 21.68 },
    "P30 LRS": { monthly: 148.68 }
  }
};

describe("recommendControlPlaneInstanceType", () => {
  it("uses D8 through 100 workers and D32 above 100", () => {
    assert.equal(recommendControlPlaneInstanceType(9), "Standard_D8s_v5");
    assert.equal(recommendControlPlaneInstanceType(101), "Standard_D32s_v5");
  });

  it("honors advanced override", () => {
    assert.equal(resolveControlPlaneInstanceType(9, true, "Standard_D16s_v5"), "Standard_D16s_v5");
    assert.equal(resolveControlPlaneInstanceType(9, false, "Standard_D16s_v5"), "Standard_D8s_v5");
  });
});

describe("pool naming", () => {
  it("renumbers auto pools after delete", () => {
    const pools = [
      { id: "a", name: "pool 1", autoName: true, instanceType: "Standard_D4s_v5", count: 3 },
      { id: "b", name: "pool 2", autoName: true, instanceType: "Standard_D4s_v5", count: 3 }
    ];
    const remaining = renumberAutoPoolNames(pools.filter((p) => p.id !== "a"));
    assert.equal(remaining[0].name, "pool 1");
  });

  it("keeps custom names and assigns pool 1 to the next auto pool", () => {
    const pools = [
      { id: "a", name: "pool 1", autoName: true, instanceType: "Standard_D4s_v5", count: 3 },
      applyPoolName(
        { id: "b", name: "pool 2", autoName: true, instanceType: "Standard_D4s_v5", count: 3 },
        "gpu"
      )
    ];
    const remaining = renumberAutoPoolNames(pools.filter((p) => p.id !== "a"));
    assert.equal(remaining[0].name, "gpu");
    assert.equal(remaining[0].autoName, false);
    assert.equal(nextAutoPoolName(remaining), "pool 1");
  });
});

describe("calculateAroComparison", () => {
  it("merges rows and marks architecture-specific lines as N/A", () => {
    const input = {
      machinePools: [createDefaultMachinePool()],
      controlPlaneInstanceType: "Standard_D8s_v5"
    };
    const comparison = calculateAroComparison(rates, pricing, input, "monthly");
    const hcpFee = comparison.rows.find((row) => row.id === "hcp-management");
    const cpVms = comparison.rows.find((row) => row.id === "control-plane-vms");
    assert.ok(hcpFee);
    assert.ok(cpVms);
    assert.equal(hcpFee.standardNa, true);
    assert.equal(hcpFee.hcpNa, false);
    assert.equal(hcpFee.standard, null);
    assert.ok(hcpFee.hcp > 0);
    assert.equal(cpVms.hcp, null);
    assert.equal(cpVms.hcpNa, true);
    assert.ok(cpVms.standard > 0);
    assert.ok(comparison.totals.hcp != null);
    assert.ok(comparison.totals.standard != null);
    assert.ok(comparison.totals.standard > comparison.totals.hcp);
  });
});

describe("machine pools", () => {
  it("sums workers and license vCPUs across pools", () => {
    const pools = [
      { instanceType: "Standard_D4s_v5", count: 6 },
      { instanceType: "Standard_D8s_v5", count: 3 }
    ];
    assert.equal(totalWorkerCount(pools), 9);
    assert.equal(totalWorkerVcpus(pools, pricing), 6 * 4 + 3 * 8);
  });

  it("requires at least one pool and enforces cluster minimums", () => {
    assert.ok(validateMachinePools({ hcp: true, machinePools: [] }).length);
    assert.ok(
      validateMachinePools({
        hcp: true,
        machinePools: [{ instanceType: "Standard_D4s_v5", count: 1 }]
      }).length
    );
    assert.deepEqual(
      validateMachinePools({
        hcp: true,
        machinePools: [createDefaultMachinePool()]
      }),
      []
    );
  });

  it("emits separate line items per pool", () => {
    const result = calculateAroEstimate(
      rates,
      pricing,
      {
        hcp: true,
        machinePools: [
          { name: "General", instanceType: "Standard_D4s_v5", count: 6 },
          { name: "Large", instanceType: "Standard_D8s_v5", count: 3 }
        ],
        controlPlaneInstanceType: "Standard_D8s_v5"
      },
      "hourly"
    );
    const vmLines = result.lines.filter((line) => line.id.endsWith("-vms"));
    assert.equal(vmLines.length, 2);
    const licenseLine = result.lines.find((line) => line.id === "openshift-license");
    assert.equal(roundMoney(licenseLine.amount), roundMoney((6 * 4 + 3 * 8) * (0.171 / 4)));
  });
});