---
date: "2026-12-07"
title: "CUDN internet egress through Azure Firewall on ARO (standard architecture), Part 2"
tags: ["ARO", "ARO Standard", "Virtualization"]
authors:
  - "Ahmed ElGendy"
validated_version: "4.22"
---

## Overview

This guide provides internet access for OpenShift Virtualization VMs on an advertised ClusterUserDefinedNetwork (CUDN) using an Azure user-defined route (UDR) on the existing worker subnet and Azure Firewall Standard.

This is Part 2 of [Deploying BGP Cloud Connector on ARO (standard architecture)]([/experts/aro/bgp-cloud-connector/](https://cloud.redhat.com/experts/aro/bgp-cloud-connector/)). Complete Part 1 first to configure BGP Cloud Connector, Azure Route Server, the advertised CUDN, and the test VM. This guide adds the firewall and outbound route, then verifies the original VM source address, public SNAT, and reply traffic.

BGP Cloud Connector configures route advertisements and node forwarding, while Azure Route Server exchanges and distributes routes. Neither the Operator nor Route Server carries workload traffic. The packets travel through the worker nodes, OVN-Kubernetes, and the Azure network fabric, which must have a route to the firewall for internet egress. In this example, the worker subnet uses the firewall as its internet next hop. 

> **Caution:** The default route applies to every worker node in the associated subnet, including node-originated traffic and hosted workloads. It is not limited to the CUDN VMs. Allow the workers' required outbound dependencies before attaching the route table. Changing the return path can also disrupt existing connections, including console and ingress access; outbound allow rules alone do not prevent asymmetric routing. In this example, we apply the UDR to the subnet of the worker node pool dedicated to hosting guest VMs.

## Architecture

```text
Outbound:
CUDN VM → hosting worker → subnet UDR → Azure Firewall → internet
                                        SNAT to firewall public IP

Reply:
Internet → Azure Firewall → BGP router node → OVN-Kubernetes → CUDN VM
           reverse SNAT

Control plane:
BGP router nodes ↔ Azure Route Server → distributes the CUDN return route
```

Azure Firewall tracks the connection and translates the reply back to the VM's private address. Route Server distributes the CUDN route; it does not forward the packets. No inbound DNAT rule is required for replies to an outbound connection. See [Azure Firewall SNAT](https://learn.microsoft.com/en-us/azure/firewall/snat-private-range) and [Azure Route Server FAQ](https://learn.microsoft.com/en-us/azure/route-server/route-server-faq).

## Prerequisites

You need:

- the working ARO (standard architecture), BGP Cloud Connector, Route Server, and CUDN configuration from Part 1
- the `bgp-test-vm` VM in the `bgp-test-vms` namespace, with working SSH access
- Azure CLI, `oc`, and permission to create the firewall and manage the worker subnet's route table
- space in the existing VNet for `AzureFirewallSubnet`, unless it already exists
- Firewall network rule logs available in Log Analytics (Optional final verification)

Azure Firewall and its public IP incur charges. The commands use Bash and the resource names from Part 1.

## 1. Set the variables

Set the values for the environment configured in Part 1. Set the name of the existing worker subnet. If creating `AzureFirewallSubnet`, choose an unused prefix inside the VNet address space.

```bash
export SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
export RESOURCE_GROUP="<resource-group-containing-the-vnet>"
export LOCATION="<azure-region>"
export VNET_NAME="<vnet-name>"
export CUDN_CIDR="10.201.0.0/16"
export WORKER_SUBNET_NAME="<existing-worker-subnet>"
export WORKER_SUBNET_CIDR="$(az network vnet subnet show \
  -g "${RESOURCE_GROUP}" --vnet-name "${VNET_NAME}" \
  -n "${WORKER_SUBNET_NAME}" --query addressPrefix -o tsv)"
export FIREWALL_SUBNET_CIDR="<subnet_from_your_vnet"
export FIREWALL_NAME="cudn-egress-fw"
export FIREWALL_POLICY_NAME="cudn-egress-policy"
export FIREWALL_PIP_NAME="cudn-egress-pip"
export EGRESS_ROUTE_TABLE_NAME="cudn-egress-rt"
```

Confirm `WORKER_SUBNET_CIDR` matches the existing worker subnet prefix before creating the firewall rule.

## 2. Create the firewall

Azure Firewall requires a subnet named `AzureFirewallSubnet`. If it already exists, reuse it and omit the subnet creation command.

```bash
az network vnet subnet create -g "${RESOURCE_GROUP}" \
  --vnet-name "${VNET_NAME}" -n AzureFirewallSubnet \
  --address-prefixes "${FIREWALL_SUBNET_CIDR}"

az network public-ip create -g "${RESOURCE_GROUP}" \
  -n "${FIREWALL_PIP_NAME}" --location "${LOCATION}" \
  --sku Standard --allocation-method Static

az network firewall policy create -g "${RESOURCE_GROUP}" \
  -n "${FIREWALL_POLICY_NAME}" --location "${LOCATION}" --sku Standard

az network firewall policy rule-collection-group create \
  -g "${RESOURCE_GROUP}" --policy-name "${FIREWALL_POLICY_NAME}" \
  -n cudn-egress --priority 200

az network firewall policy rule-collection-group collection add-filter-collection \
  -g "${RESOURCE_GROUP}" --policy-name "${FIREWALL_POLICY_NAME}" \
  --rule-collection-group-name cudn-egress \
  --name allow-internet --collection-priority 200 --action Allow \
  --rule-name cudn-and-worker-internet --rule-type NetworkRule \
  --source-addresses "${CUDN_CIDR}" "${WORKER_SUBNET_CIDR}" \
  --destination-addresses '*' --destination-ports '*' \
  --ip-protocols TCP UDP

az network firewall create -g "${RESOURCE_GROUP}" \
  -n "${FIREWALL_NAME}" --location "${LOCATION}" \
  --sku AZFW_VNet --tier Standard \
  --firewall-policy "${FIREWALL_POLICY_NAME}" \
  --vnet-name "${VNET_NAME}" --conf-name primary \
  --public-ip "${FIREWALL_PIP_NAME}"

export FIREWALL_PRIVATE_IP="$(az network firewall show \
  -g "${RESOURCE_GROUP}" -n "${FIREWALL_NAME}" \
  --query 'ipConfigurations[0].privateIPAddress' -o tsv)"
export FIREWALL_PUBLIC_IP="$(az network public-ip show \
  -g "${RESOURCE_GROUP}" -n "${FIREWALL_PIP_NAME}" \
  --query ipAddress -o tsv)"

az network firewall show -g "${RESOURCE_GROUP}" -n "${FIREWALL_NAME}" \
  --query '{state:provisioningState,privateIP:ipConfigurations[0].privateIPAddress}' \
  -o table
```

Continue when the firewall reports `Succeeded` and has a private IP. This test rule allows outbound TCP and UDP from the CUDN and worker subnet. For production, restrict it to the required VM destinations and [ARO outbound dependencies](https://learn.microsoft.com/en-us/azure/openshift/concepts-networking#required-outbound-connectivity).

## 3. Enable IP forwarding on VM workers

If not already configured, label every worker that can host a CUDN VM and select those nodes for forwarding. These are Kubernetes node labels, not Azure resource tags.

```bash
export VM_WORKER_NODES="<vm-worker-node-1> <vm-worker-node-2> <vm-worker-node-3>"
for node in ${VM_WORKER_NODES}; do
  oc label node "${node}" workload=virt --overwrite
  machine_ref="$(oc get node "${node}" \
    -o jsonpath='{.metadata.annotations.machine\.openshift\.io/machine}')"
  machine_namespace="${machine_ref%%/*}"
  machine_name="${machine_ref##*/}"
  machineset_name="$(oc get machine "${machine_name}" -n "${machine_namespace}" \
    -o jsonpath='{.metadata.labels.machine\.openshift\.io/cluster-api-machineset}')"
  oc patch machineset "${machineset_name}" -n "${machine_namespace}" \
    --type=merge \
    --patch '{"spec":{"template":{"spec":{"metadata":{"labels":{"workload":"virt"}}}}}}'
done

oc patch bgpcloudconfiguration cluster --type=merge \
  --patch '{"spec":{"forwardingNodeSelector":{"workload":"virt"}}}'

oc get nodes -l workload=virt -o wide
oc get bgpcloudconfiguration cluster -o yaml
```

The MachineSet label ensures replacement and scaled-out nodes also match. BGP Cloud Connector enables Azure NIC IP forwarding for matching workers without making them additional BGP speakers. Keep `routerNodeSelector` unchanged. See [BGP Cloud Connector forwarding node selection](https://github.com/openshift/bgp-cloud-connector/blob/main/docs/custom-resources.md).

Confirm Azure NIC forwarding is enabled. List the NICs in the ARO managed resource group and compare their private IPs with the worker addresses above:

```bash
export MANAGED_RESOURCE_GROUP="$(oc get infrastructure cluster \
  -o jsonpath='{.status.platformStatus.azure.resourceGroupName}')"

az network nic list -g "${MANAGED_RESOURCE_GROUP}" \
  --query '[].{NIC:name,IP:ipConfigurations[0].privateIPAddress,IPForwarding:enableIPForwarding}' \
  -o table
```

Every CUDN VM worker NIC must show `IPForwarding: True`. Wait for Operator reconciliation and recheck if necessary; forwarding must be enabled before testing egress.

## 4. Add the default route to the worker subnet

Keep BGP route propagation enabled so the worker NICs retain routes distributed by Route Server alongside the new default UDR. These learned routes appear in the NICs’ effective routes; Route Server does not modify the route table’s configured entries.

```bash
az network vnet subnet show -g "${RESOURCE_GROUP}" \
  --vnet-name "${VNET_NAME}" -n "${WORKER_SUBNET_NAME}" \
  --query '{prefix:addressPrefix,routeTable:routeTable.id}' -o yaml
```

For a worker subnet without an existing route table:

```bash
az network route-table create -g "${RESOURCE_GROUP}" \
  -n "${EGRESS_ROUTE_TABLE_NAME}" --location "${LOCATION}" \
  --disable-bgp-route-propagation false

az network route-table route create -g "${RESOURCE_GROUP}" \
  --route-table-name "${EGRESS_ROUTE_TABLE_NAME}" -n internet-egress \
  --address-prefix 0.0.0.0/0 --next-hop-type VirtualAppliance \
  --next-hop-ip-address "${FIREWALL_PRIVATE_IP}"

az network vnet subnet update -g "${RESOURCE_GROUP}" \
  --vnet-name "${VNET_NAME}" -n "${WORKER_SUBNET_NAME}" \
  --route-table "${EGRESS_ROUTE_TABLE_NAME}"
```

Associate the route table with the worker subnet that hosts the test VM. Do not associate it with `AzureFirewallSubnet` or the control plane subnet. If using an existing route table, reuse its name in `EGRESS_ROUTE_TABLE_NAME`, skip table creation, and review any existing default route before adding or updating it.

Verify the effective routes on the Azure NIC of the worker currently hosting the test VM:

```bash
export VM_NODE="$(oc get vmi bgp-test-vm -n bgp-test-vms \
  -o jsonpath='{.status.nodeName}')"
export WORKER_VM_ID="$(oc get node "${VM_NODE}" -o jsonpath='{.spec.providerID}')"
export WORKER_VM_ID="${WORKER_VM_ID#azure://}"
export WORKER_NIC_ID="$(az vm show --ids "${WORKER_VM_ID}" \
  --query 'networkProfile.networkInterfaces[0].id' -o tsv)"

az network nic show --ids "${WORKER_NIC_ID}" \
  --query '{NIC:name,IP:ipConfigurations[0].privateIPAddress,IPForwarding:enableIPForwarding}' \
  -o table

az network nic show-effective-route-table \
  --ids "${WORKER_NIC_ID}" \
  -o table
```

Expect an `Active` default route with source `User`, next-hop type `VirtualAppliance`, and next-hop IP matching `${FIREWALL_PRIVATE_IP}`. An overridden system default route may also appear as `Invalid`. Effective routes show the Azure forwarding configuration; the HTTPS and firewall log checks below verify actual traffic. See [diagnosing Azure routing](https://learn.microsoft.com/en-us/azure/virtual-network/diagnose-network-routing-problem).

```
$ az network nic show --ids "${WORKER_NIC_ID}" \
  --query '{NIC:name,IP:ipConfigurations[0].privateIPAddress,IPForwarding:enableIPForwarding}' \
  -o table

NIC                                IP        IPForwarding
---------------------------------  --------  --------------
vms-egress-westeurope-1-jvxbj-nic  10.0.4.4  True


az network nic show-effective-route-table \
  --ids "${WORKER_NIC_ID}" \
  -o table
Source                 State    Address Prefix    Next Hop Type          Next Hop IP
---------------------  -------  ----------------  ---------------------  -----------------
Default                Active   10.0.6.0/24       VnetLocal
Default                Active   10.0.0.0/21       VnetLocal
VirtualNetworkGateway  Active   10.201.0.0/16     VirtualNetworkGateway  10.0.4.4 10.0.4.5
Default                Invalid  0.0.0.0/0         Internet
User                   Active   0.0.0.0/0         VirtualAppliance       10.0.5.4               <<<
Default                Active   10.0.0.4/32       InterfaceEndpoint

```

## 5. Verify internet access and SNAT

Use the existing CUDN test VM from Part 1. Confirm its hosting node belongs to the worker subnet associated with the route table:

```bash
oc get vmi bgp-test-vm -n bgp-test-vms -o wide
oc get nodes -o wide
```

> **Note:** Use HTTPS rather than `ping` to verify this internet egress path. Azure Firewall does not support public SNAT for non-TCP/UDP protocols such as ICMP, so an internet ping can fail even when HTTPS works. This limitation concerns internet-bound public SNAT, rather than all ICMP traffic through the firewall. See [Azure Firewall known issues](https://learn.microsoft.com/en-us/azure/firewall/firewall-known-issues).

Connect to the VM as `cloud-user` using the SSH key and routed access path configured in Part 1. Run inside the guest:

```bash
ip -4 -brief address show dev enp1s0

curl --noproxy '*' --resolve one.one.one.one:443:1.1.1.1   -sS -o /dev/null   -w 'HTTP %{http_code}\n'   https://one.one.one.one/

curl -4 --noproxy '*' --fail --show-error --max-time 20 https://api.ipify.org && echo
```

In the Azure CLI terminal, retrieve the firewall public IP:

```bash
az network public-ip show -g "${RESOURCE_GROUP}" \
  -n "${FIREWALL_PIP_NAME}" --query ipAddress -o tsv
```

The HTTPS request should return `HTTP 200`. The IP reported by `api.ipify.org` must match the firewall public IP. Together, these show that the guest can establish an internet connection, Azure Firewall applies public SNAT, and the reply reaches the guest. `--noproxy '*'` bypasses any HTTP proxy configured in the guest.

```
[cloud-user@bgp-test-vm ~]$ ip -4 -brief address show dev enp1s0
enp1s0           UP             10.201.0.3/16
[cloud-user@bgp-test-vm ~]$ curl --noproxy '*' --resolve one.one.one.one:443:1.1.1.1   -sS -o /dev/null   -w 'HTTP %{http_code}\n'   https://one.one.one.one/
HTTP 200
[cloud-user@bgp-test-vm ~]$
[cloud-user@bgp-test-vm ~]$ curl -4 --noproxy '*' --fail --show-error --max-time 20 https://api.ipify.org && echo
20.105.187.247
[cloud-user@bgp-test-vm ~]$
---
az network public-ip show -g "${RESOURCE_GROUP}" \
  -n "${FIREWALL_PIP_NAME}" --query ipAddress -o tsv

20.105.187.247
```

## 6. Verify the original source IP in firewall logs

Open the firewall's **Logs** page. Replace the sample address with the test VM's CUDN IP and run:

```kusto
AzureDiagnostics
| where TimeGenerated > ago(30m)
| where Category == "AzureFirewallNetworkRule"
| parse msg_s with Protocol " request from " SourceIp ":" SourcePort:int " to " DestinationIp ":" DestinationPort:int *
| where SourceIp == "10.201.0.3"
| where DestinationPort == 443
| project TimeGenerated, SourceIp, SourcePort,
          DestinationIp, DestinationPort, Protocol, msg_s
| order by TimeGenerated desc
```

The matching connection must show the VM's CUDN address as `SourceIp`, destination port `443`, and action `Allow`. This proves the original CUDN source reaches the firewall.

```


DestinationIp    DestinationPort    Protocol    SourceIp    SourcePort    TableName      TimeGenerated                Msg_s
---------------  -----------------  ----------  ----------  ------------  -------------  ---------------------------  ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
1.1.1.1          443                TCP         10.201.0.3  34808         PrimaryResult  2026-12-07T22:07:31.556803Z  TCP request from 10.201.0.3:34808 to 1.1.1.1:443. Action: Allow.. Policy: test-cudn-egress-policy. Rule Collection Group: cudn-egress. Rule Collection: allow-cudn-pilot. Rule: Allow-all
172.67.74.152    443                TCP         10.201.0.3  48388         PrimaryResult  2026-12-07T21:45:18.803133Z  TCP request from 10.201.0.3:48388 to 172.67.74.152:443. Action: Allow.. Policy: test-cudn-egress-policy. Rule Collection Group: cudn-egress. Rule Collection: allow-cudn-pilot. Rule: Allow-all
104.26.12.205    443                TCP         10.201.0.3  48508         PrimaryResult  2026-12-07T21:45:13.686398Z  TCP request from 10.201.0.3:48508 to 104.26.12.205:443. Action: Allow.. Policy: test-cudn-egress-policy. Rule Collection Group: cudn-egress. Rule Collection: allow-cudn-pilot. Rule: Allow-all
```
The network rule log records the original source, rather than the public SNAT translation. Use it together with the public IP comparison and successful HTTPS response above. `AZFWNatRule` records DNAT rules and is not evidence of outbound SNAT. See [AZFWNetworkRule](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/azfwnetworkrule) and [AZFWNatRule](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/azfwnatrule).

## References

- [Part 1: Deploying BGP Cloud Connector on ARO (standard architecture)](/experts/aro/bgp-cloud-connector/)
- [Azure Firewall SNAT](https://learn.microsoft.com/en-us/azure/firewall/snat-private-range)
- [Azure Route Server FAQ](https://learn.microsoft.com/en-us/azure/route-server/route-server-faq)
