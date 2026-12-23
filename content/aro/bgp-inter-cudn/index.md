---
date: "2026-12-17"
title: "Routing Inter-CUDN Traffic Through an Azure Hub NVA on ARO Standard"
tags: ["ARO"]
authors:
  - Diana Sari
  - Daniel Axelrod
  - Charlotte Fung
validated_version: "4.22"
---

## Overview

ClusterUserDefinedNetworks (CUDNs) isolate workloads from the default cluster network and from other CUDNs. Some environments require traffic between two CUDNs to pass through an external firewall. They can also require the firewall and destination workload to see the original source address.

We tested this path on Azure Red Hat OpenShift (ARO) Standard:

![flow diagram](images/flow-diagram.png)
<br />

The test used BGP Cloud Connector to advertise both CUDN prefixes. Two user-defined routes (UDRs) on the ARO worker subnet sent those prefixes to a Linux network virtual appliance (NVA) in a peered hub virtual network. The NVA used routes learned from Azure Route Server for the return path. It forwarded packets without source NAT (SNAT) or destination NAT (DNAT).

{{< alert state="warning" >}}
<p>This design requires the unsupported OVN-Kubernetes setting <code>advertised-udn-isolation-mode: loose</code>. A production deployment requires a customer-specific, Red Hat-approved support exception that explicitly covers this setting and use case. An exception approved for another customer or OpenShift version does not apply.</p>
<p>The exception is for loose advertised-CUDN isolation. It does not mean that BGP Cloud Connector is generally unsupported. This article describes an engineering test, not a generally supported reference architecture. Keep strict isolation enabled unless Red Hat has approved the exception for your environment.</p>
{{< /alert >}}

## Architecture

![architecture diagram](images/arch-diagram.png)
<br />

The test environment contained:

- ARO Standard 4.22.22 with private API and ingress
- `UserDefinedRouting` outbound mode with NAT Gateway for ordinary cluster egress
- BGP Cloud Connector 1.1.0
- one Azure Route Server, `inter-cudn-routeserver`, with endpoint IPs `10.0.4.68` and `10.0.4.69`
- three `Standard_D8s_v5` workers, two of which were labeled `bgp_router=true`
- four established BGP sessions, one from each router worker to each Route Server endpoint
- CUDN 1, `10.201.0.0/16`, with a test pod at `10.201.0.4`
- CUDN 2, `10.202.0.0/16`, with a test pod at `10.202.0.3`
- a peered hub VNet, `10.10.0.0/24`
- an Ubuntu 22.04 NVA at `10.10.0.4`

Azure prefers a UDR over a BGP route with the same prefix. On the worker NICs, the two `/16` UDRs therefore selected the NVA. The NVA subnet did not have those UDRs. Its NIC retained the two BGP-learned `/16` routes through the ARO router workers. These separate routing contexts prevented a loop.

## Prerequisites

Our tested environment was an ARO Standard cluster provisioned with `outboundType: UserDefinedRouting`. A NAT Gateway provided ordinary cluster egress. We added the two CUDN-specific routes to the hub NVA separately during this test. Enabling UDR outbound mode by itself does not configure the inter-CUDN firewall path.

The test cluster was upgraded from OpenShift 4.21.22 to 4.22.22 before installing BGP Cloud Connector 1.1.0. BGP Cloud Connector requires OpenShift 4.22 or later on ARO Standard. If a supported OpenShift version is unavailable during cluster creation, upgrade to a supported version before installing BGP Cloud Connector.

Complete the common BGP setup in [Deploying BGP Cloud Connector on ARO Standard](/experts/aro/bgp-cloud-connector/) before continuing. That guide uses a standard non-UDR cluster, so use it for the common BGP configuration, but do not assume that its cluster provisioning configuration matches this test. Confirm that:

- BGP Cloud Connector 1.1.0 is installed from the `redhat-operators` catalog.
- FRR and RouteAdvertisements are enabled and ready.
- exactly two intended workers match `bgp_router=true`.
- both router-worker Azure NICs have IP forwarding enabled.
- both CUDN prefixes are learned through both router workers.
- each CUDN can reach an Azure test endpoint without SNAT.
- the ARO worker subnet has a dedicated route table.
- the hub address space does not overlap the ARO VNet, service network, cluster network, either CUDN, or connected Azure networks.
- the NVA subnet can use routes propagated from the spoke Route Server.
- for production use, a customer-specific, Red Hat-approved support exception covers `advertised-udn-isolation-mode: loose` on the deployed OpenShift version.

The commands require Azure CLI, `oc`, `jq`, `rg`, SSH access to the private NVA, and an explicit kubeconfig for the intended cluster.

## 1. Confirm the BGP and CUDN baseline

The tested `BGPCloudConfiguration` used local ASN `65001` and selected two router workers. Set the Azure identifiers for your environment instead of copying identifiers from this test:

```bash
export AZURE_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
export ARO_RESOURCE_GROUP="<aro-resource-group>"
export ROUTE_SERVER_NAME="<route-server-name>"

cat > bgp-cloud-configuration.yaml <<EOF
apiVersion: networking.openshift.io/v1beta1
kind: BGPCloudConfiguration
metadata:
  name: cluster
spec:
  platform: Azure
  routerNodeSelector:
    bgp_router: "true"
  bgp:
    localASN: 65001
    livenessDetection: bgp-keepalive
  azure:
    subscriptionID: ${AZURE_SUBSCRIPTION_ID}
    resourceGroup: ${ARO_RESOURCE_GROUP}
    routeServerName: ${ROUTE_SERVER_NAME}
EOF

oc apply -f bgp-cloud-configuration.yaml
oc get bgpcloudconfiguration cluster -o yaml
```

We created both CUDNs through `BGPRouting`, which lets BGP Cloud Connector own the generated CUDN resources. Apply the complete definitions and wait for both owner resources:

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: bgp-test-cudn1
  labels:
    cluster-udn: test-cudn1
    k8s.ovn.org/primary-user-defined-network: ""
---
apiVersion: networking.openshift.io/v1beta1
kind: BGPRouting
metadata:
  name: test-cudn1
spec:
  network:
    name: test-cudn1
    subnets:
      - 10.201.0.0/16
---
apiVersion: v1
kind: Namespace
metadata:
  name: bgp-test-cudn2
  labels:
    cluster-udn: test-cudn2
    k8s.ovn.org/primary-user-defined-network: ""
---
apiVersion: networking.openshift.io/v1beta1
kind: BGPRouting
metadata:
  name: test-cudn2
spec:
  network:
    name: test-cudn2
    subnets:
      - 10.202.0.0/16
EOF

oc wait bgprouting/test-cudn1 --for=condition=Ready=True --timeout=10m
oc wait bgprouting/test-cudn2 --for=condition=Ready=True --timeout=10m
oc get bgprouting,clusteruserdefinednetwork,routeadvertisements -o wide
```

The test pods used the UBI 9 Apache image and ran only on router-labeled workers. Create both pods and wait for them to become ready:

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Pod
metadata:
  name: cudn1-http
  namespace: bgp-test-cudn1
  labels:
    app: cudn1-http
spec:
  nodeSelector:
    bgp_router: "true"
  containers:
    - name: httpd
      image: registry.access.redhat.com/ubi9/httpd-24:latest
      ports:
        - name: http
          containerPort: 8080
  restartPolicy: Always
---
apiVersion: v1
kind: Pod
metadata:
  name: cudn2-http
  namespace: bgp-test-cudn2
  labels:
    app: cudn2-http
spec:
  nodeSelector:
    bgp_router: "true"
  containers:
    - name: httpd
      image: registry.access.redhat.com/ubi9/httpd-24:latest
      ports:
        - name: http
          containerPort: 8080
  restartPolicy: Always
EOF

oc wait -n bgp-test-cudn1 pod/cudn1-http --for=condition=Ready --timeout=5m
oc wait -n bgp-test-cudn2 pod/cudn2-http --for=condition=Ready --timeout=5m
oc get pods -n bgp-test-cudn1 -o wide
oc get pods -n bgp-test-cudn2 -o wide
```

Read the assigned IPv4 addresses and verify that each belongs to its intended CUDN before configuring Azure or the NVA. Keep these exports in the shell used for the remaining commands:

```bash
export CUDN1_IP="$(oc get pod cudn1-http -n bgp-test-cudn1 -o json |
  jq -r '.status.podIPs[].ip | select(startswith("10.201."))')"
export CUDN2_IP="$(oc get pod cudn2-http -n bgp-test-cudn2 -o json |
  jq -r '.status.podIPs[].ip | select(startswith("10.202."))')"

test -n "${CUDN1_IP}" && test "${CUDN1_IP%.*}" != "${CUDN1_IP}" || exit 1
test -n "${CUDN2_IP}" && test "${CUDN2_IP%.*}" != "${CUDN2_IP}" || exit 1

case "${CUDN1_IP}" in 10.201.*) ;; *) echo 'Unexpected CUDN 1 IP' >&2; exit 1 ;; esac
case "${CUDN2_IP}" in 10.202.*) ;; *) echo 'Unexpected CUDN 2 IP' >&2; exit 1 ;; esac

printf 'CUDN1_IP=%s\nCUDN2_IP=%s\n' "${CUDN1_IP}" "${CUDN2_IP}"
```

Continue only after Azure Route Server and the relevant NIC effective routes show both `/16` prefixes through both router workers.

## 2. Create the peered hub and NVA

We created these experiment-owned Azure resources:

- a hub resource group and VNet using `10.10.0.0/24`
- an NVA subnet using `10.10.0.0/27`
- a `Standard_D2s_v5` Ubuntu 22.04 VM with static address `10.10.0.4`
- an NVA NIC with Azure IP forwarding enabled and no public IP
- an NSG that allowed SSH only from the existing jump host and TCP 8080 only for the two test pod addresses
- two VNet peerings between the ARO spoke and the hub

Provision the hub VNet, NVA, NIC, and NSG in a customer-owned resource group, not in the ARO managed resource group. The following Azure CLI commands are examples of the important settings, not a complete deployment script:

```bash
export SPOKE_RESOURCE_GROUP="<spoke-resource-group>"
export SPOKE_VNET="<aro-spoke-vnet>"
export HUB_RESOURCE_GROUP="<hub-resource-group>"
export HUB_VNET="<hub-vnet>"
export NVA_NIC="<nva-nic-name>"
export NVA_IP="10.10.0.4"

SPOKE_VNET_ID="$(az network vnet show \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --name "${SPOKE_VNET}" --query id -o tsv)"
HUB_VNET_ID="$(az network vnet show \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --name "${HUB_VNET}" --query id -o tsv)"

az network vnet peering create \
  --name inter-cudn-spoke-to-hub \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --vnet-name "${SPOKE_VNET}" \
  --remote-vnet "${HUB_VNET_ID}" \
  --allow-vnet-access \
  --allow-forwarded-traffic \
  --allow-gateway-transit

az network vnet peering create \
  --name inter-cudn-hub-to-spoke \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --vnet-name "${HUB_VNET}" \
  --remote-vnet "${SPOKE_VNET_ID}" \
  --allow-vnet-access \
  --allow-forwarded-traffic \
  --use-remote-gateways

az network nic update \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --name "${NVA_NIC}" \
  --ip-forwarding true
```

The spoke-to-hub peering allowed gateway transit. The hub-to-spoke peering used the remote gateway so the NVA subnet could receive routes propagated from the spoke Route Server.

Before adding worker-subnet routes, first confirm that the NVA receives usable routes to both CUDNs:

```bash
az network nic show-effective-route-table \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --name "${NVA_NIC}" --output json |
  jq -r '.value[] |
    select(any(.addressPrefix[];
      . == "10.201.0.0/16" or . == "10.202.0.0/16")) |
    [.addressPrefix[0], .state, .source,
     .nextHopType, (.nextHopIpAddress | join(","))] | @tsv'
```

Both `/16` routes must be `Active`, use next-hop type `VirtualNetworkGateway`, and list next-hop addresses that match the NIC addresses of the ARO workers labeled as router nodes. Stop if the NVA does not learn both routes. Do not compensate by adding the worker steering routes to the NVA subnet.

## 3. Configure forwarding and the firewall policy

Enable Linux forwarding and create one experiment-owned nftables table. Do not create a NAT table:

```bash
export NVA_SSH_TARGET="azureuser@${NVA_IP}"
ssh "${NVA_SSH_TARGET}" 'sudo sysctl -w net.ipv4.ip_forward=1'

ssh "${NVA_SSH_TARGET}" \
  'sudo nft delete table inet inter_cudn_transit 2>/dev/null || true;
   sudo nft -f -' <<EOF
table inet inter_cudn_transit {
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related counter accept
    ip saddr ${CUDN1_IP} ip daddr ${CUDN2_IP} tcp dport 8080 counter accept
    ip saddr ${CUDN2_IP} ip daddr ${CUDN1_IP} tcp dport 8080 counter accept
  }
}
EOF

ssh "${NVA_SSH_TARGET}" \
  'sudo nft list table inet inter_cudn_transit'
```

The tested NVA had no public IP and was accessed through an existing jump host. Configure SSH to reach the NVA using your environment's private management path. Do not place private keys or credentials in scripts or shell history.

These rules cover only the two tested pod addresses and TCP port 8080. Adjusting the rules for other endpoints was not tested.

## 4. Add the worker-subnet routes

After confirming both NVA return routes, add only the two CUDN-wide routes to the route table already associated with the worker subnet. Do not add them to the control-plane or NVA subnet. These Azure CLI commands are examples:

```bash
export WORKER_ROUTE_TABLE="<worker-route-table>"

az network route-table route create \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" \
  --name inter-cudn1-via-hub-nva \
  --address-prefix 10.201.0.0/16 \
  --next-hop-type VirtualAppliance \
  --next-hop-ip-address "${NVA_IP}"

az network route-table route create \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" \
  --name inter-cudn2-via-hub-nva \
  --address-prefix 10.202.0.0/16 \
  --next-hop-type VirtualAppliance \
  --next-hop-ip-address "${NVA_IP}"
```

During our test, we first used endpoint-specific `/32` routes and then changed only those two routes to the CUDN-wide `/16` prefixes shown above. Review the equivalent change when using another provisioning tool. Stop if it proposes changes to the control-plane route table, NAT Gateway, ARO cluster, or unrelated routes.

After creating or updating the routes, check every worker NIC and the NVA NIC:

```bash
export ARO_MANAGED_RESOURCE_GROUP="<aro-managed-resource-group>"

az network route-table route list \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" --output table

for nic in $(az network nic list \
  --resource-group "${ARO_MANAGED_RESOURCE_GROUP}" \
  --query "[?contains(name,'worker')].name" -o tsv); do
  echo "NIC: ${nic}"
  az network nic show-effective-route-table \
    --resource-group "${ARO_MANAGED_RESOURCE_GROUP}" \
    --name "${nic}" --output json |
    jq -r '.value[] |
      select(any(.addressPrefix[];
        . == "10.201.0.0/16" or . == "10.202.0.0/16")) |
      [.addressPrefix[0], .state, .source,
       .nextHopType, (.nextHopIpAddress | join(","))] | @tsv'
done

az network nic show-effective-route-table \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --name "${NVA_NIC}" --output json |
  jq -r '.value[] |
    select(any(.addressPrefix[];
      . == "10.201.0.0/16" or . == "10.202.0.0/16")) |
    [.addressPrefix[0], .state, .source,
     .nextHopType, (.nextHopIpAddress | join(","))] | @tsv'
```

The worker NICs must show the UDRs as `Active`, with `VirtualAppliance` next hop `${NVA_IP}`. The equal-prefix BGP routes were present but `Invalid` on those NICs because Azure selected the UDRs. The NVA NIC must still show the BGP-learned `/16` routes as active. The worker routing context therefore sends inter-CUDN traffic to the NVA, while the separate NVA-subnet routing context sends it back through the ARO router workers. Because the NVA subnet does not use the worker-subnet UDRs, the packet does not loop back to the NVA.

## 5. Temporarily enable loose isolation

First record the strict state and confirm that direct HTTP fails in both directions. The ConfigMap must not already exist:

```bash
oc get configmap ovn-kubernetes-config-overrides \
  -n openshift-network-operator

oc exec -n bgp-test-cudn1 cudn1-http -- \
  curl --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  "http://${CUDN2_IP}:8080"
oc exec -n bgp-test-cudn2 cudn2-http -- \
  curl --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  "http://${CUDN1_IP}:8080"
```

Both commands timed out in strict mode.

{{< alert state="warning" >}}
<p>This setting is unsupported. Use it only in a disposable test environment unless a customer-specific, Red Hat-approved support exception covers production use. Roll back by deleting this ConfigMap, waiting for the Network Operator to reconcile, and verifying that strict isolation is restored. Delete the ConfigMap immediately if reconciliation or cluster health changes unexpectedly.</p>
{{< /alert >}}

Apply only the tested OpenShift 4.22 ConfigMap mechanism:

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: ConfigMap
metadata:
  name: ovn-kubernetes-config-overrides
  namespace: openshift-network-operator
data:
  advertised-udn-isolation-mode: loose
EOF
```

Wait for the Network Operator and OVN-Kubernetes to reconcile before testing:

```bash
oc wait clusteroperator/network --for=condition=Available=True --timeout=10m
oc wait clusteroperator/network --for=condition=Progressing=False --timeout=10m
oc wait clusteroperator/network --for=condition=Degraded=False --timeout=10m
```

Confirm the live controller argument and the advertised-network isolation port-group membership:

```bash
OVN_POD="$(oc get pods -n openshift-ovn-kubernetes \
  -l app=ovnkube-node -o json |
  jq -r '.items[] |
    select(any(.spec.containers[]; .name == "ovnkube-controller")) |
    select(any(.spec.containers[]; .name == "nbdb")) |
    .metadata.name' | head -1)"
test -n "${OVN_POD}"

oc exec -n openshift-ovn-kubernetes "${OVN_POD}" \
  -c ovnkube-controller -- ps -ef |
  rg 'advertised-udn-isolation-mode=loose'

oc exec -n openshift-ovn-kubernetes "${OVN_POD}" -c nbdb -- \
  ovn-nbctl --format=json --columns=name,ports list port_group |
  jq '[.data[] |
    select(.[0] | test("advertised|isolation";"i")) |
    {name:.[0],portCount:(.[1][1] | length)}]'
```

In our 4.22 test, the selected `ovnkube-node` pod contained both `ovnkube-controller` and `nbdb`; the command does not assume that every OVN pod has those containers. The isolation port group had zero ports in loose mode. Stop and restore strict mode if the controller argument or port-group state does not match.

## 6. Test the firewall path

Run new HTTP connections in both directions. Fixed source ports make packet captures and firewall counters easier to correlate. These were the allow-test commands:

```bash
oc exec -n bgp-test-cudn1 cudn1-http -- \
  curl --interface "${CUDN1_IP}" --local-port 61101 \
  --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  -w 'forward http=%{http_code} local=%{local_ip} remote=%{remote_ip}\n' \
  "http://${CUDN2_IP}:8080/"

oc exec -n bgp-test-cudn2 cudn2-http -- \
  curl --interface "${CUDN2_IP}" --local-port 62101 \
  --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  -w 'reverse http=%{http_code} local=%{local_ip} remote=%{remote_ip}\n' \
  "http://${CUDN1_IP}:8080/"
```

The UBI Apache containers returned HTTP 403 because their document roots were empty. The response still proved that TCP and HTTP completed.

Our focused NVA capture contained both unchanged tuples:

```text
10.201.0.4.61204 > 10.202.0.3.8080
10.202.0.3.62204 > 10.201.0.4.8080
```

To correlate the path, run captures in separate terminals before starting connections with the focused source ports. The support-tools image keeps packet-capture tools off the RHCOS host:

```bash
export ROUTER_NODE_1="<first-router-node>"
export ROUTER_NODE_2="<second-router-node>"

ssh "${NVA_SSH_TARGET}" \
  "sudo timeout 20 tcpdump -nn -tttt -i eth0 \
  'tcp and (port 61204 or port 62204)'"

oc debug "node/${ROUTER_NODE_1}" \
  --image=registry.redhat.io/rhel9/support-tools -- \
  timeout 20 tcpdump -nn -tttt -i any \
  'tcp and (port 61204 or port 62204)'

oc debug "node/${ROUTER_NODE_2}" \
  --image=registry.redhat.io/rhel9/support-tools -- \
  timeout 20 tcpdump -nn -tttt -i any \
  'tcp and (port 61204 or port 62204)'
```

Use the same curl commands with source ports `61204` and `62204` while those captures run. Captures on both router workers showed the original addresses plus Geneve delivery to the workload node. We observed no SNAT or DNAT.

To test enforcement, replace the experiment table with the same two flows set to `drop`, then start new connections with unused source ports:

```bash
ssh "${NVA_SSH_TARGET}" \
  'sudo nft delete table inet inter_cudn_transit 2>/dev/null || true;
   sudo nft -f -' <<EOF
table inet inter_cudn_transit {
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related counter accept
    ip saddr ${CUDN1_IP} ip daddr ${CUDN2_IP} tcp dport 8080 counter drop
    ip saddr ${CUDN2_IP} ip daddr ${CUDN1_IP} tcp dport 8080 counter drop
  }
}
EOF

oc exec -n bgp-test-cudn1 cudn1-http -- \
  curl --interface "${CUDN1_IP}" --local-port 61151 \
  --connect-timeout 3 --max-time 5 -sS -o /dev/null \
  "http://${CUDN2_IP}:8080/"

oc exec -n bgp-test-cudn2 cudn2-http -- \
  curl --interface "${CUDN2_IP}" --local-port 62151 \
  --connect-timeout 3 --max-time 5 -sS -o /dev/null \
  "http://${CUDN1_IP}:8080/"

ssh "${NVA_SSH_TARGET}" \
  'sudo nft list table inet inter_cudn_transit'
```

Both directions timed out and each drop rule counted the SYN retries. Restore the allow policy and use new source ports for the recovery test:

```bash
ssh "${NVA_SSH_TARGET}" \
  'sudo nft delete table inet inter_cudn_transit 2>/dev/null || true;
   sudo nft -f -' <<EOF
table inet inter_cudn_transit {
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related counter accept
    ip saddr ${CUDN1_IP} ip daddr ${CUDN2_IP} tcp dport 8080 counter accept
    ip saddr ${CUDN2_IP} ip daddr ${CUDN1_IP} tcp dport 8080 counter accept
  }
}
EOF

oc exec -n bgp-test-cudn1 cudn1-http -- \
  curl --interface "${CUDN1_IP}" --local-port 61152 \
  --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  -w 'forward recovery http=%{http_code}\n' \
  "http://${CUDN2_IP}:8080/"

oc exec -n bgp-test-cudn2 cudn2-http -- \
  curl --interface "${CUDN2_IP}" --local-port 62152 \
  --connect-timeout 5 --max-time 10 -sS -o /dev/null \
  -w 'reverse recovery http=%{http_code}\n' \
  "http://${CUDN1_IP}:8080/"
```

New connections succeeded in both directions. Because the deny tests reached the NVA and failed there, we did not observe a direct bypass path.

The final `/16` test results were:

| Phase | Direction | Result |
|-------|-----------|--------|
| Allow | CUDN 1 to CUDN 2 | HTTP 403, source and destination unchanged |
| Allow | CUDN 2 to CUDN 1 | HTTP 403, source and destination unchanged |
| Deny | CUDN 1 to CUDN 2 | Timed out, NVA drop counter increased |
| Deny | CUDN 2 to CUDN 1 | Timed out, NVA drop counter increased |
| Recovery | CUDN 1 to CUDN 2 | HTTP 403 |
| Recovery | CUDN 2 to CUDN 1 | HTTP 403 |

Throughout the test, all four BGP sessions remained established. Both CUDNs retained no-NAT connectivity to the Azure tester. Ordinary node egress continued through the NAT Gateway. All six nodes remained Ready and no ClusterOperator was unhealthy.

## Troubleshooting incomplete CUDN advertisement

When we first created both `BGPRouting` resources at the same time, Azure Route Server learned both prefixes, but OVN's `AdvertisedNetwork:advertised-network-subnets:v4` address set contained only `10.202.0.0/16`. CUDN 1 traffic was SNATed from `10.201.0.4` to worker address `10.0.2.4`.

The Kubernetes owner and selector chain was correct for both networks. Both `BGPRouting` resources were Ready, both generated CUDNs had `advertise=true`, and the shared `RouteAdvertisements` resource was accepted. We also found transient external patch-port lookup failures during initial creation. The exact controller race was not proven.

We preserved the diagnostics, then deleted and recreated only the experiment-owned CUDN 1 `BGPRouting` resource and pod in sequence. We did not edit the shared `RouteAdvertisements` resource, restart OVN, or edit OVN databases. Reuse the same CUDN 1 and test-pod definitions from Section 1:

```bash
oc delete pod cudn1-http -n bgp-test-cudn1
oc delete bgprouting test-cudn1
oc wait --for=delete \
  clusteruserdefinednetwork/cluster-udn-test-cudn1 --timeout=5m

cat <<'EOF' | oc apply -f -
apiVersion: networking.openshift.io/v1beta1
kind: BGPRouting
metadata:
  name: test-cudn1
spec:
  network:
    name: test-cudn1
    subnets:
      - 10.201.0.0/16
EOF

oc wait bgprouting/test-cudn1 --for=condition=Ready=True --timeout=10m

cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Pod
metadata:
  name: cudn1-http
  namespace: bgp-test-cudn1
  labels:
    app: cudn1-http
spec:
  nodeSelector:
    bgp_router: "true"
  containers:
    - name: httpd
      image: registry.access.redhat.com/ubi9/httpd-24:latest
      ports:
        - name: http
          containerPort: 8080
  restartPolicy: Always
EOF

oc wait -n bgp-test-cudn1 pod/cudn1-http --for=condition=Ready --timeout=5m

export CUDN1_IP="$(oc get pod cudn1-http -n bgp-test-cudn1 -o json |
  jq -r '.status.podIPs[].ip | select(startswith("10.201."))')"
test -n "${CUDN1_IP}"
case "${CUDN1_IP}" in 10.201.*) ;; *) echo 'Unexpected CUDN 1 IP' >&2; exit 1 ;; esac
printf 'CUDN1_IP=%s\n' "${CUDN1_IP}"
```

The recreated pod can receive a different address. If it changes, update the NVA NSG rule for the CUDN 1 endpoint before recreating the inline nftables policy or running further tests.

After recreation, the advertised-network address set contained both `/16` prefixes. Both CUDNs had the expected SNAT exemptions and preserved their source addresses to Azure. Preserve inspect data and open an OVN-Kubernetes support case if this behavior recurs. Do not assume that deleting and recreating the owner resource is appropriate for a production network.

## Known limitations

We tested only the topology and versions listed in this article. We did not test:

- a commercial firewall or Palo Alto Networks high availability
- ExpressRoute or Azure VMware Solution connectivity
- OpenShift Virtualization guest VMs
- internet egress from CUDN workloads
- router-worker, NVA, or Route Server failure recovery
- IPv6, UDP, or ports other than TCP 8080
- overlapping CUDN or connected-network prefixes
- more than two CUDNs
- a supported production deployment without a customer-specific support exception

The test does not establish supportability for the worker-subnet UDR and peered-hub design. Confirm the complete design with Red Hat and Microsoft before production use.

## Cleanup

Restore strict isolation first, even if a traffic test fails:

```bash
oc delete configmap ovn-kubernetes-config-overrides \
  -n openshift-network-operator --ignore-not-found
oc wait clusteroperator/network --for=condition=Available=True --timeout=10m
oc wait clusteroperator/network --for=condition=Progressing=False --timeout=10m
oc wait clusteroperator/network --for=condition=Degraded=False --timeout=10m
```

Confirm direct inter-CUDN HTTP times out again. Also confirm that both CUDNs still reach the independent Azure tester, all four BGP sessions remain established, and ordinary node egress still uses its original path.

The rollback can replace OVN pods. Select a current pod that contains both required containers, then confirm the live controller no longer uses loose mode and that the isolation port group contains both CUDN logical ports:

```bash
OVN_POD="$(oc get pods -n openshift-ovn-kubernetes \
  -l app=ovnkube-node -o json |
  jq -r '.items[] |
    select(any(.spec.containers[]; .name == "ovnkube-controller")) |
    select(any(.spec.containers[]; .name == "nbdb")) |
    .metadata.name' | head -1)"
test -n "${OVN_POD}"

if oc exec -n openshift-ovn-kubernetes "${OVN_POD}" \
  -c ovnkube-controller -- ps -ef |
  rg 'advertised-udn-isolation-mode=loose'; then
  echo 'Loose mode is still active; stop cleanup and investigate.' >&2
  exit 1
fi

oc exec -n openshift-ovn-kubernetes "${OVN_POD}" -c nbdb -- \
  ovn-nbctl --format=json --columns=name,ports list port_group |
  jq '[.data[] |
    select(.[0] | test("advertised|isolation";"i")) |
    {name:.[0],portCount:(.[1][1] | length)}]'
```

Then remove the experiment in dependency order:

1. Remove only the two experiment-owned worker-subnet UDRs with the provisioning method that created them.
2. Confirm the worker route table no longer contains the experiment routes.
3. On the NVA, delete only the experiment nftables table and disable Linux forwarding.
4. Remove the two experiment-owned VNet peerings.
5. Remove the NVA, its NIC, NSG, subnet, hub VNet, and other experiment-owned resources with the provisioning method that created them.
6. Confirm that the experiment routes, peerings, and hub resources are gone. Leave the ARO Route Server and its BGP peerings intact because they belong to the BGP baseline.

Use the same provisioning method that owns each Azure resource. If Terraform or another infrastructure-as-code tool created the routes, peerings, or hub resources, remove only those experiment resources from its configuration and review the resulting plan before applying it. Do not also delete those resources with Azure CLI. The following delete commands apply only to resources created and owned through Azure CLI:

```bash
az network route-table route delete \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" \
  --name inter-cudn1-via-hub-nva

az network route-table route delete \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" \
  --name inter-cudn2-via-hub-nva

az network route-table route list \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --route-table-name "${WORKER_ROUTE_TABLE}" --output table

ssh "${NVA_SSH_TARGET}" \
  'sudo nft delete table inet inter_cudn_transit'
ssh "${NVA_SSH_TARGET}" \
  'sudo sysctl -w net.ipv4.ip_forward=0'

az network vnet peering delete \
  --name inter-cudn-hub-to-spoke \
  --resource-group "${HUB_RESOURCE_GROUP}" \
  --vnet-name "${HUB_VNET}"

az network vnet peering delete \
  --name inter-cudn-spoke-to-hub \
  --resource-group "${SPOKE_RESOURCE_GROUP}" \
  --vnet-name "${SPOKE_VNET}"
```

Delete the hub resource group only if it contains exclusively experiment-owned resources and you have verified its inventory. Otherwise, remove the experiment resources individually.

Do not remove BGP Cloud Connector, the ARO Route Server or its BGP peerings, CUDNs, or shared ARO resources unless they are also owned by a separately reviewed cleanup plan.
