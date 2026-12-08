---
date: "2026-12-07"
title: "CUDN internet egress through Azure Firewall on ARO (standard architecture), Part 2"
tags: ["ARO", "ARO Standard", "Virtualization"]
authors:
  - "Ahmed ElGendy"
validated_version: "4.22"
---

## Overview

This guide enables internet access for OpenShift Virtualization VMs on an advertised ClusterUserDefinedNetwork (CUDN) through the Azure Firewall already providing outbound connectivity for an Azure Red Hat OpenShift (ARO) cluster with standard architecture and UserDefinedRouting.

This is Part 2 of [Deploying BGP Cloud Connector on ARO](/experts/aro/bgp-cloud-connector/). Complete Part 1 first to configure BGP Cloud Connector, Azure Route Server, the advertised CUDN, and the test VM. This guide adds a network rule for the CUDN source prefix and verifies node forwarding, existing routing, public SNAT, and reply traffic.

BGP Cloud Connector configures route advertisements and node forwarding, while Azure Route Server exchanges and distributes routes. Neither the Operator nor Route Server carries workload traffic. Packets travel through worker nodes, OVN-Kubernetes, and the Azure network fabric using the existing route to the firewall.

> **Note:** The existing worker-subnet default route applies to worker-node traffic and hosted workloads. This procedure preserves that routing and the existing cluster egress rules, adding an allow rule for the advertised CUDN source prefix.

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

- a private ARO (standard architecture) cluster created with `UserDefinedRouting`, with working outbound connectivity through an existing Azure Firewall
- the BGP Cloud Connector, Route Server, and advertised CUDN configuration from Part 1
- an existing worker-subnet default route to the firewall and a return route from the firewall to the advertised CUDN through the BGP router nodes; if the firewall is in a hub VNet, the required peering and route propagation must already be configured
- the `bgp-test-vm` VM in the `bgp-test-vms` namespace, with working SSH access
- Azure CLI, `oc`, access to read the cluster's Azure networking configuration, and permission to update the firewall's attached policy
- network rule logs in Log Analytics for the optional final verification

Private API or ingress visibility does not determine the cluster's outbound type. This procedure does not convert a `Loadbalancer` cluster to `UserDefinedRouting` or change subnet routing.

The commands use Bash. The public-IP comparison assumes the firewall performs public SNAT directly, without an upstream NAT Gateway or forced-tunneling egress appliance.

## 1. Identify the existing firewall and attached policy

Set the names of the existing resources. The firewall can be in a different resource group from the cluster VNet. The examples assume these resources are in the selected subscription.

```bash
export SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
export ARO_RESOURCE_GROUP="<aro-cluster-resource-group>"
export ARO_CLUSTER_NAME="<aro-cluster-name>"
export RESOURCE_GROUP="<resource-group-containing-the-cluster-vnet>"
export VNET_NAME="<cluster-vnet-name>"
export WORKER_SUBNET_NAME="<existing-worker-subnet>"
export CUDN_CIDR="10.201.0.0/16"
export FIREWALL_RESOURCE_GROUP="<existing-firewall-resource-group>"
export FIREWALL_NAME="<existing-firewall-name>"

az aro show -g "${ARO_RESOURCE_GROUP}" -n "${ARO_CLUSTER_NAME}" \
  --query 'networkProfile.outboundType' -o tsv
```

Confirm the cluster reports `UserDefinedRouting` before proceeding.

Retrieve the firewall's attached policy, private IPs, and public IP resource IDs:

```bash
az network firewall show -g "${FIREWALL_RESOURCE_GROUP}" \
  -n "${FIREWALL_NAME}" \
  --query '{Policy:firewallPolicy.id,PrivateIPs:ipConfigurations[].privateIPAddress,PublicIPResources:ipConfigurations[].publicIPAddress.id}' \
  -o yaml

export FIREWALL_POLICY_ID="$(az network firewall show \
  -g "${FIREWALL_RESOURCE_GROUP}" -n "${FIREWALL_NAME}" \
  --query firewallPolicy.id -o tsv)"
test -n "${FIREWALL_POLICY_ID}"
export FIREWALL_POLICY_NAME="${FIREWALL_POLICY_ID##*/}"
export FIREWALL_POLICY_RESOURCE_GROUP="$(az resource show \
  --ids "${FIREWALL_POLICY_ID}" --query resourceGroup -o tsv)"
export FIREWALL_PRIVATE_IP="$(az network firewall show \
  -g "${FIREWALL_RESOURCE_GROUP}" -n "${FIREWALL_NAME}" \
  --query 'ipConfigurations[0].privateIPAddress' -o tsv)"
```

Use the policy already attached to this firewall. If the policy ID is empty, this policy-based example does not apply to the firewall's current configuration.

## 2. Verify IP forwarding on VM workers

Check the existing BGP Cloud Connector selectors and worker NICs first:

```bash
oc get bgpcloudconfiguration cluster -o yaml
oc get nodes -o wide

export MANAGED_RESOURCE_GROUP="$(oc get infrastructure cluster \
  -o jsonpath='{.status.platformStatus.azure.resourceGroupName}')"

az network nic list -g "${MANAGED_RESOURCE_GROUP}" \
  --query '[].{NIC:name,IP:ipConfigurations[0].privateIPAddress,IPForwarding:enableIPForwarding}' \
  -o table
```

Compare the private IPs with the CUDN VM worker addresses. Every worker that can host these VMs must have NIC `IPForwarding: True` and be covered by the existing router or forwarding selector. If already configured, skip the following changes.

If VM workers are not covered, label the intended workers and persist the label on their MachineSets. These are Kubernetes node labels, not Azure resource tags. Use this example when `workload=virt` is the intended selector; preserve or extend an existing forwarding selection so other workloads remain covered.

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

After any changes, rerun the NIC check above and wait for Operator reconciliation. Every CUDN VM worker NIC must show `IPForwarding: True` before testing egress.

## 3. Verify existing worker-subnet routing

Read the subnet's existing route table association:

```bash
export WORKER_ROUTE_TABLE_ID="$(az network vnet subnet show \
  -g "${RESOURCE_GROUP}" --vnet-name "${VNET_NAME}" \
  -n "${WORKER_SUBNET_NAME}" --query routeTable.id -o tsv)"
test -n "${WORKER_ROUTE_TABLE_ID}"

az network route-table show --ids "${WORKER_ROUTE_TABLE_ID}" \
  --query '{DisableBGPPropagation:disableBgpRoutePropagation,Routes:routes[].{Name:name,Prefix:addressPrefix,NextHopType:nextHopType,NextHopIP:nextHopIpAddress}}' \
  -o yaml
```

Expect the existing `0.0.0.0/0` route to point to the firewall's private IP, with BGP propagation enabled (`DisableBGPPropagation: false`). Route Server contributes learned routes to NIC effective routes; it does not modify the configured UDR entries. If the required routing is missing, resolve that prerequisite with the network owner before proceeding.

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

## 4. Add the CUDN HTTPS rule to the existing policy

List the policy's existing rule collection groups and select the group used for outbound network rules:

```bash
az network firewall policy rule-collection-group list \
  -g "${FIREWALL_POLICY_RESOURCE_GROUP}" --policy-name "${FIREWALL_POLICY_NAME}" \
  --query '[].{Name:name,Priority:priority}' -o table

export FIREWALL_RULE_COLLECTION_GROUP="<existing-network-rule-collection-group>"

az network firewall policy rule-collection-group collection list \
  -g "${FIREWALL_POLICY_RESOURCE_GROUP}" --policy-name "${FIREWALL_POLICY_NAME}" \
  --rule-collection-group-name "${FIREWALL_RULE_COLLECTION_GROUP}" -o json
```

Choose an unused collection name and priority after reviewing the existing and inherited policy rules. The example uses priority `200`; change it to fit the policy. Add a network allow collection to that existing group:

```bash
az network firewall policy rule-collection-group collection add-filter-collection \
  -g "${FIREWALL_POLICY_RESOURCE_GROUP}" --policy-name "${FIREWALL_POLICY_NAME}" \
  --rule-collection-group-name "${FIREWALL_RULE_COLLECTION_GROUP}" \
  --name allow-cudn-https --collection-priority 200 --action Allow \
  --rule-name cudn-https --rule-type NetworkRule \
  --source-addresses "${CUDN_CIDR}" \
  --destination-addresses '*' --destination-ports 443 \
  --ip-protocols TCP
```

This example permits outbound TCP port 443 from the CUDN prefix only. Existing worker-subnet rules remain unchanged. Network rules are evaluated before application rules, so this broad HTTPS allow would bypass application-rule destination restrictions for the matching traffic. Use approved destination restrictions rather than `*` when the existing policy requires them. For production, use the approved VM destinations and ports. If restricting the test to `1.1.1.1`, separately permit the public-IP lookup endpoint used below.

## 5. Verify internet access and SNAT

Use the existing CUDN test VM from Part 1. Confirm its hosting node belongs to the worker subnet associated with the route table:

```bash
oc get vmi bgp-test-vm -n bgp-test-vms -o wide
oc get nodes -o wide
```

> **Note:** Use HTTPS rather than `ping` to verify this internet egress path. Azure Firewall does not support public SNAT for non-TCP/UDP protocols such as ICMP, so an internet ping can fail even when HTTPS works. This limitation concerns internet-bound public SNAT, rather than all ICMP traffic through the firewall. See [Azure Firewall known issues](https://learn.microsoft.com/en-us/azure/firewall/firewall-known-issues).

Connect to the VM as `cloud-user` as configured in Part 1. Run inside the guest:

```bash
ip -4 -brief address show dev enp1s0

curl --noproxy '*' --resolve one.one.one.one:443:1.1.1.1   -sS -o /dev/null   -w 'HTTP %{http_code}\n'   https://one.one.one.one/

curl -4 --noproxy '*' --fail --show-error --max-time 20 https://api.ipify.org && echo
```

In the Azure CLI terminal, list the public IP addresses attached to the existing firewall:

```bash
for public_ip_id in $(az network firewall show \
  -g "${FIREWALL_RESOURCE_GROUP}" -n "${FIREWALL_NAME}" \
  --query 'ipConfigurations[].publicIPAddress.id' -o tsv); do
  az network public-ip show --ids "${public_ip_id}" --query ipAddress -o tsv
done
```

The HTTPS request should return `HTTP 200`. The IP reported by `api.ipify.org` must match one of the firewall public IPs. With a single public IP, it should match that address exactly. If the existing design uses a NAT Gateway or upstream egress appliance, compare against that component's public IP instead. For the direct firewall egress design used here, these checks show that the guest can establish an internet connection, Azure Firewall applies public SNAT, and the reply reaches the guest. `--noproxy '*'` bypasses any HTTP proxy configured in the guest.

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
Firewall public IP:

20.105.187.247
```

## 6. Verify the original source IP in firewall logs (optional)

The following query uses the `AzureDiagnostics` logging mode. Open the firewall's **Logs** page. Replace the sample address with the test VM's CUDN IP and run:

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

The captured output below uses deployment-specific policy and rule names. The matching connection must show the VM's CUDN address as `SourceIp`, destination port `443`, and action `Allow`. This proves the original CUDN source reaches the firewall.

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
