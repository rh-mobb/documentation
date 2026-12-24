---
date: "2026-12-20"
title: "Connecting OpenShift Virtualization VMs to Azure Virtual WAN with BGP Cloud Connector on ARO"
tags: ["ARO", "ARO Standard", "Virtualization"]
authors:
  - "Ahmed ElGendy"
  - "Diana Sari"
validated_version: "4.22"
---

## Overview

This guide shows how to connect virtual machines (VMs) running on OpenShift Virtualization in Azure Red Hat OpenShift (ARO) to your existing infrastructure through Azure Virtual WAN (vWAN).

New to BGP or OpenShift networking? See the [glossary](#terminology) at the end of this guide.

If your organization has already invested in vWAN for its Azure landing zone, you can reuse the same hub and the routing policies your networking team has approved. The hub can distribute routes to your OpenShift VMs just as it distributes routes between your Azure virtual networks (VNets) and on-premises sites.

Connecting the new ARO VNet to the hub gives Azure a route to the compute subnet. The OpenShift VMs use a separate address range on a ClusterUserDefinedNetwork (CUDN). You'll configure BGP Cloud Connector (BCC) in Azure mode so two ARO compute nodes advertise that range directly to the hub router. A concise [Manual-mode appendix](#optional-appendix-configure-manual-mode) covers explicit neighbor configuration.

This guide is an alternative to [Deploying BGP Cloud Connector on ARO](/experts/aro/bgp-cloud-connector/). You can use your existing hub without deploying Azure Route Server.

We tested this configuration using ARO Standard 4.22.25 with a service principal, OpenShift Virtualization 4.22.19, and BCC 1.2.1. Note that direct vWAN integration is not currently documented as a native BCC configuration. Confirm supportability with Red Hat and Microsoft before deploying in production.

## Architecture

The Test Client VM represents a workload reaching ARO from another location. We placed it in a separate VNet connected to the same vWAN hub. In your environment, that traffic might also originate from an on-premises site connected through ExpressRoute or VPN. The steps below validate the VNet-to-VNet path. Verify on-premises route exchange separately.

![arch diagram](images/arch-diagram.png)

1. Each BGP-speaking compute node, called a router node in this guide, runs FRRouting (FRR) and peers with both IP addresses of the virtual hub router. Two router nodes give you four BGP sessions.
2. BCC creates a primary Layer 2 CUDN and configures route advertisements. FRR advertises `10.201.0.0/16` to both hub router IPs.
3. The Test Client VM sends a packet to a VM running on OpenShift Virtualization at `10.201.0.3`. The hub forwards it to a router node. OVN-Kubernetes delivers it to the VM, even when the VM runs on another compute node.
4. The reply leaves through the hosting compute node's Azure NIC with source IP `10.201.0.3`. Azure routes it through the hub to the Test Client VM.

The main walkthrough uses Azure mode. The networking team creates the Azure peers in step 3, while BCC receives read-only access to discover the hub and peer entries.

| Mode | Hub discovery | Compute NIC forwarding | Use case |
| --- | --- | --- | --- |
| Azure | BCC reads the hub and its peers | BCC reconciles forwarding on selected compute nodes | Primary procedure in this guide |
| Manual | Supply both router IPs and the hub ASN | Enable it outside BCC | Optional fallback when hub discovery access is unavailable |

## Prerequisites

- An existing Standard Virtual WAN hub. For a standalone demo, create one in Step 0.
- A Linux Test Client VM in a separate VNet. Step 0 shows how to connect that VNet to the lab hub.
- A new ARO Standard cluster using a service principal, with OpenShift Virtualization installed, a working pull secret and virtualization-capable compute nodes. See [Deploying OpenShift Virtualization on ARO](/experts/aro/aro-virt/).
- A VNet eligible for a hub connection and a VM prefix that does not overlap any VNet, pod, service or connected site network.
- OpenShift `cluster-admin` access to label nodes, install BCC and create cluster-wide networking resources.
- Bash, Azure CLI with the `virtual-wan` extension, `oc`, `jq`, and SSH access to the Test Client VM.

Allow TCP 179 between the two router nodes and both hub router IPs. For the Test Client VM allow TCP 8080 to the OpenShift guest VM.

### Azure permissions

Your networking and cluster teams can perform these steps using separate identities. [Network Contributor](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/networking#network-contributor) is a built-in role that covers the network operations below when scoped to the relevant resources. For custom roles, review the [Microsoft.Network permissions](https://learn.microsoft.com/en-us/azure/role-based-access-control/permissions/networking) and the linked resources in your environment.

| Task | Permissions to check |
| --- | --- |
| Connect the ARO VNet | Read the hub, its route tables and the VNet. Create or update the connection with `Microsoft.Network/virtualHubs/hubVirtualNetworkConnections/write` and allow `Microsoft.Network/virtualNetworks/peer/action` on the VNet. |
| Configure BGP peers | Read and write `Microsoft.Network/virtualHubs/bgpConnections` on the hub. Removing stale peers also requires delete access. |
| Enable compute node IP forwarding | Read and write `Microsoft.Network/networkInterfaces` on the compute NICs. Linked resources can also require `Microsoft.Network/virtualNetworks/subnets/join/action` and `Microsoft.Network/loadBalancers/backendAddressPools/join/action`. |
| Inspect the Test Client VM | Read the VM with `Microsoft.Compute/virtualMachines/read` and its NIC with `Microsoft.Network/networkInterfaces/read`. Query active routes with `Microsoft.Network/networkInterfaces/effectiveRouteTable/action`. |

We used the cluster service principal for compute NIC updates in Azure mode. An ARO managed resource group [deny assignment](https://learn.microsoft.com/en-us/azure/role-based-access-control/deny-assignments) can block an update even when an identity has Network Contributor. Verify effective access rather than bypassing a deny assignment.

### Check the landing zone routing policy

Microsoft [requires the VNet connection hosting the BGP peers](https://learn.microsoft.com/en-us/azure/virtual-wan/scenario-bgp-peering-hub) to be associated with the hub's `defaultRouteTable`. This applies to the ARO spoke in this design. Other spokes can use different route tables.

- **Association** determines which routes the hub uses for traffic arriving from the ARO VNet.
- **Propagation** determines which hub route tables learn the connection's routes. If the hub uses custom tables, the ARO connection must propagate to the same set of custom tables as the hub's ExpressRoute and VPN connections.

Check that the Test Client VM's spoke can learn the CUDN prefix and that the ARO spoke has a return route. For route exchange with ExpressRoute or VPN sites, enable branch-to-branch routing. A secured hub requires Routing Intent for this peering model.

If your landing zone requires the ARO connection to use a custom association, review the design with your networking team before proceeding. Keep existing segmentation and inspection policies in place.

### Set the environment variables

This guide assumes you are connecting a new ARO spoke to an existing vWAN hub. If you already have a hub, set the variables below and go directly to Step 1. For a lab, use new names for `HUB_RG` and `HUB_NAME` in place of the existing hub values.

Use the same Bash session for the following steps. Replace the placeholders and check the current Azure subscription and OpenShift context before making changes. The example uses one Azure subscription.

```bash
az account set --subscription "<subscription-id>"
export RESOURCE_GROUP="<aro-vnet-resource-group>"
export VNET_NAME="<aro-vnet-name>"
export HUB_RG="<existing-hub-resource-group>"
export HUB_NAME="<existing-hub-name>"
export CONNECTION_NAME="aro-vwan"
export TEST_CLIENT_RG="<test-client-vm-resource-group>"
export TEST_CLIENT_VM="<test-client-vm-name>"
export LOCAL_ASN=65001
export CUDN_CIDR="10.201.0.0/16"
export CUDN_VM_IP="10.201.0.3"

oc whoami --show-server
oc get nodes -o wide
az account show --query '[name,id]' -o table
VNET_ID=$(az network vnet show -g "$RESOURCE_GROUP" -n "$VNET_NAME" --query id -o tsv)
```

## 0. (Optional lab setup) Create a Standard Virtual WAN hub and connect the ARO spoke

Use this step only for a demo without an existing hub. The lab uses default routing and keeps internet egress in each spoke. You need permission to create the resource group, Virtual WAN, hub and spoke connections. The hub incurs charges while deployed.

Choose a dedicated hub address range that does not overlap either spoke, your cluster networks or any VM networks. This example uses `10.250.0.0/23` in West Europe. Use two lab VNets that are eligible for hub connections.

```bash
LOCATION=westeurope
VWAN_NAME=lab-vwan
HUB_PREFIX=10.250.0.0/23

az group create -n "$HUB_RG" -l "$LOCATION"
az network vwan create -g "$HUB_RG" -n "$VWAN_NAME" -l "$LOCATION" --type Standard
az network vhub create -g "$HUB_RG" -n "$HUB_NAME" -l "$LOCATION" \
  --vwan "$VWAN_NAME" --address-prefix "$HUB_PREFIX" --sku Standard
```

Check the [virtual hub](https://learn.microsoft.com/en-us/cli/azure/network/vhub#az-network-vhub-create) before adding the spokes. Repeat the following command until the hub shows `Succeeded` and the router shows `Provisioned`.

```bash
az network vhub show -g "$HUB_RG" -n "$HUB_NAME" \
  --query '{Hub:provisioningState,Router:routingState,IPs:virtualRouterIps}' -o json
```

Connect the ARO VNet to the hub. This creates the path to the compute subnet. BCC and the BGP peers will advertise the VM network later.

```bash
HUB_ID=$(az network vhub show -g "$HUB_RG" -n "$HUB_NAME" --query id -o tsv)
TABLE_ID="$HUB_ID/hubRouteTables/defaultRouteTable"
az network vhub connection create -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n "$CONNECTION_NAME" --remote-vnet "$VNET_ID" --internet-security false \
  --associated-route-table "$TABLE_ID" --propagated-route-tables "$TABLE_ID" \
  --labels default --query '[name,provisioningState]'
```

Connect the separate VNet that hosts the Test Client VM. Use the resource group of its VNet, which can differ from the VM resource group.

```bash
CLIENT_VNET_ID=$(az network vnet show -g "<test-client-vnet-resource-group>" \
  -n "<test-client-vnet-name>" --query id -o tsv)
az network vhub connection create -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n lab-client-spoke --remote-vnet "$CLIENT_VNET_ID" --internet-security false \
  --associated-route-table "$TABLE_ID" --propagated-route-tables "$TABLE_ID" \
  --labels default --query '[name,provisioningState]'
```

Once both connections show `Succeeded`, skip Step 1a and continue with Step 1b.

## 1. Connect and verify the ARO spoke

### 1a. Connect to an existing hub

```bash
HUB_ID=$(az network vhub show -g "$HUB_RG" -n "$HUB_NAME" --query id -o tsv)
az network vhub connection list -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  --query '[].{Name:name,VNet:remoteVirtualNetwork.id,State:provisioningState}' -o table
```

If the VNet is already connected, set `CONNECTION_NAME` to its existing connection name and skip creation. Check the association and propagation in the connection details below.

For a new connection, use the following example only if your landing zone uses default propagation and keeps internet egress in the spoke. If your hub uses custom propagation or centralized internet inspection, have your networking team create the connection using the approved settings, then continue with the connection ID.

```bash
TABLE_ID="$HUB_ID/hubRouteTables/defaultRouteTable"
az network vhub connection create -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n "$CONNECTION_NAME" --remote-vnet "$VNET_ID" --internet-security false \
  --associated-route-table "$TABLE_ID" --propagated-route-tables "$TABLE_ID" \
  --labels default --query '[name,provisioningState]'
```

### 1b. Verify the connection and discover the BGP endpoints

Read the connection ID and both BGP endpoints. Continue only when the connection shows `Succeeded`, the remote VNet matches `VNET_ID`, and the router has two distinct IPv4 addresses. Choose a local ASN different from the hub ASN and outside Azure's reserved ranges.

```bash
CONNECTION_ID="$HUB_ID/hubVirtualNetworkConnections/$CONNECTION_NAME"
az rest --method get --uri "https://management.azure.com$CONNECTION_ID?api-version=2024-05-01" \
  --query 'properties.{State:provisioningState,VNet:remoteVirtualNetwork.id,Association:routingConfiguration.associatedRouteTable.id,Propagation:routingConfiguration.propagatedRouteTables}'
ROUTER=$(az rest --method get --uri "https://management.azure.com$HUB_ID?api-version=2024-05-01")
HUB_IP1=$(jq -er '.properties.virtualRouterIps[0]' <<<"$ROUTER")
HUB_IP2=$(jq -er '.properties.virtualRouterIps[1]' <<<"$ROUTER")
HUB_ASN=$(jq -er '.properties.virtualRouterAsn' <<<"$ROUTER")
echo "$HUB_IP1 $HUB_IP2 AS $HUB_ASN"
```

## 2. Select the compute nodes

Choose two compute nodes in different availability zones to peer with the hub. In this example all three compute nodes can host VMs.

```bash
export ROUTER_1="<compute-node-1-name>"
export ROUTER_2="<compute-node-3-name>"
export VM_COMPUTE="<compute-node-2-name>"
oc label node "$ROUTER_1" "$ROUTER_2" "$VM_COMPUTE" workload=virt
oc label node "$ROUTER_1" "$ROUTER_2" bgp_router=true
oc get nodes -L workload,bgp_router -o wide
```

Verify that only the intended routers match `bgp_router=true`. For dedicated MachineSets, also set the corresponding labels under `spec.template.spec.metadata.labels` so replacement nodes inherit them.

Azure IP forwarding is required on the router nodes **and every compute node that can host a VM on the advertised network**. A compute node can send traffic with a VM source IP even if it has no BGP sessions. In Azure mode, leave forwarding unchanged so BCC can reconcile the selected NICs in step 5.

List the Azure NICs in the ARO managed resource group. Match each compute node's `INTERNAL-IP` from `oc get nodes` to the private IP in the output.

```bash
MANAGED_RG=$(oc get infrastructure cluster \
  -o jsonpath='{.status.platformStatus.azure.resourceGroupName}')

az network nic list -g "$MANAGED_RG" \
  --query '[].{NIC:name,IP:ipConfigurations[0].privateIPAddress,Forwarding:enableIPForwarding}' -o table
```

Record the two router IPs and keep the non-peering compute node separate from the two routers.

```bash
ROUTER_1_IP="<router-1-internal-ip>"
ROUTER_2_IP="<router-2-internal-ip>"
```

Return to your hub administrator identity for the next step. In Azure mode, do not manually enable forwarding; verify that BCC reconciles it after step 5.

## 3. Create the BGP peers on the virtual hub

```bash
az network vhub bgpconnection list -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  --query '[].{Name:name,Peer:peerIp,ASN:peerAsn}' -o table
```

Check the existing peer names and available capacity before creating one peer per router node. The hub supports up to eight BGP peers. Use unique names to avoid updating an existing peer.

Use the exact names BCC expects. Use the infrastructure name and replace the dots in each IPv4 address with hyphens.

```bash
INFRA_ID=$(oc get infrastructure cluster -o jsonpath='{.status.infrastructureName}')
PEER_1="$INFRA_ID-bgp-$(echo "$ROUTER_1_IP" | tr . -)"
PEER_2="$INFRA_ID-bgp-$(echo "$ROUTER_2_IP" | tr . -)"
echo "$PEER_1" "$PEER_2"
```

Check the names against the peer list. If a peer already exists for either IP, verify its name, ASN and connection with the networking team before proceeding. Avoid duplicate peers or overwriting existing entries.

For each router node, supply its Azure NIC IP and the **ARO hub VNet connection ID**. The connection tells Azure which spoke contains the peer. Azure rejected the peer request when we supplied only the IP and ASN.

```bash
az network vhub bgpconnection create -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n "$PEER_1" --peer-ip "$ROUTER_1_IP" --peer-asn "$LOCAL_ASN" \
  --vhub-conn "$CONNECTION_ID" --query '[name,peerIp,provisioningState]'

# Repeat this check until the first peer reaches Succeeded.
az network vhub bgpconnection show -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n "$PEER_1" --query '[name,peerIp,provisioningState]'

az network vhub bgpconnection create -g "$HUB_RG" --vhub-name "$HUB_NAME" \
  -n "$PEER_2" --peer-ip "$ROUTER_2_IP" --peer-asn "$LOCAL_ASN" \
  --vhub-conn "$CONNECTION_ID" --query '[name,peerIp,provisioningState]'
```

Provision the peers sequentially. Concurrent hub updates can return an Azure `ConflictError`; if this occurs, wait for the first operation to finish before retrying the second peer. Expect two Azure peer resources in `Succeeded` state. Check the actual BGP sessions after configuring BCC.

## 4. Install BGP Cloud Connector

Install BCC from the Red Hat catalog using Operator Lifecycle Manager. This example uses automatic approval on the stable channel. If BCC is already installed, check its version and existing configuration before proceeding.

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: openshift-bgp-cloud-connector
---
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata:
  name: bgp-cloud-connector
  namespace: openshift-bgp-cloud-connector
spec:
  targetNamespaces: [openshift-bgp-cloud-connector]
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: bgp-cloud-connector
  namespace: openshift-bgp-cloud-connector
spec:
  channel: stable
  installPlanApproval: Automatic
  name: bgp-cloud-connector
  source: redhat-operators
  sourceNamespace: openshift-marketplace
EOF

oc get csv -n openshift-bgp-cloud-connector
```

Wait for the installation to show `Succeeded`. The example uses BCC 1.2.1.

## 5. Configure BCC

Use the same subscription for the hub and ARO in this example. Ask your Azure RBAC administrator to assign the cluster service principal a custom role scoped to this hub. Use its **object ID**. The role can read the hub and all its peer entries. It grants no peer writes. The cluster identity separately needs the compute NIC permissions in the prerequisites.

```bash
SUB_ID=$(az account show --query id -o tsv)
SP_OBJECT_ID="<cluster-service-principal-object-id>"
ROLE_NAME="BCC discovery $INFRA_ID"
cat > bcc-hub-read.json <<EOF
{
  "Name": "$ROLE_NAME",
  "IsCustom": true,
  "Description": "Read the virtual hub and BGP peers",
  "Actions": [
    "Microsoft.Network/virtualHubs/read",
    "Microsoft.Network/virtualHubs/bgpConnections/read"
  ],
  "AssignableScopes": ["/subscriptions/$SUB_ID/resourceGroups/$HUB_RG"]
}
EOF
ROLE_ID=$(az role definition create --role-definition @bcc-hub-read.json --query name -o tsv)
az role assignment create --role "$ROLE_ID" --scope "$HUB_ID" \
  --assignee-object-id "$SP_OBJECT_ID" --assignee-principal-type ServicePrincipal
```

Allow time for RBAC propagation. Set `routeServerName` to the **existing vWAN hub name**. BCC discovers the router IPs and ASN. The forwarding selector includes the compute node that hosts VMs without peering.

```bash
cat <<EOF | oc apply -f -
apiVersion: networking.openshift.io/v1beta1
kind: BGPCloudConfiguration
metadata:
  name: cluster
spec:
  platform: Azure
  azure:
    subscriptionID: "$SUB_ID"
    resourceGroup: "$HUB_RG"
    routeServerName: "$HUB_NAME"
  routerNodeSelector:
    bgp_router: "true"
  forwardingNodeSelector:
    workload: virt
  bgp:
    localASN: ${LOCAL_ASN}
    livenessDetection: bgp-keepalive
EOF

oc wait bgpcloudconfiguration/cluster --for=condition=CloudResourcesReconciled --timeout=15m
az network nic list -g "$MANAGED_RG" \
  --query '[].{NIC:name,IP:ipConfigurations[0].privateIPAddress,Forwarding:enableIPForwarding}' -o table
```

Confirm forwarding is enabled on both router nodes and the forwarding-only compute node. The forwarding-only compute node should not have a BGP session. In our fresh Azure-mode test, all three NICs started with forwarding disabled; BCC enabled them, discovered the hub ASN and endpoints, and established four sessions without changing the externally provisioned peers or read-only hub access.

### Verify the configuration

```bash
oc wait bgpcloudconfiguration/cluster --for=condition=BGPSessionsEstablished --timeout=15m
oc get bgpcloudconfiguration cluster -o json | \
  jq -r '.status.conditions[] | select(.type=="BGPSessionsEstablished") | .message'
```

You should see the following message.

```text
4/4 expected BGP session(s) are Established
```

## 6. Create and advertise the VM network

Check the effective routes on the Test Client VM before advertising the prefix. The Test Client VM must be running.

```bash
TEST_CLIENT_NIC=$(az vm show -g "$TEST_CLIENT_RG" -n "$TEST_CLIENT_VM" \
  --query 'networkProfile.networkInterfaces[0].id' -o tsv)
az network nic show-effective-route-table --ids "$TEST_CLIENT_NIC" \
  --query "value[?state=='Active'].[addressPrefix[0],nextHopType,nextHopIpAddress[0]]" -o tsv
```

The Test Client VM should already have a route to the ARO VNet. Stop if another network uses the CUDN prefix. BCC can advertise it as soon as the network is ready, before you start a VM.

Create the namespace with the primary network label. The `cluster-udn` label must match `spec.network.name` in the `BGPRouting` resource.

```bash
cat <<EOF | oc apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: bgp-test-vms
  labels:
    k8s.ovn.org/primary-user-defined-network: ""
    cluster-udn: bgp-test-cudn
---
apiVersion: networking.openshift.io/v1beta1
kind: BGPRouting
metadata:
  name: bgp-test-cudn
spec:
  network:
    name: bgp-test-cudn
    subnets:
      - ${CUDN_CIDR}
EOF

oc wait bgprouting/bgp-test-cudn --for=condition=Available --timeout=5m
oc get clusteruserdefinednetwork cluster-udn-bgp-test-cudn
oc get routeadvertisements
az network nic show-effective-route-table --ids "$TEST_CLIENT_NIC" \
  --query "value[?state=='Active'].[addressPrefix[0],nextHopType,nextHopIpAddress[0]]" -o tsv | grep -F "$CUDN_CIDR"
```

After propagation, the NIC of the Test Client VM should show a route like this one.

```text
10.201.0.0/16    VirtualNetworkGateway    10.250.0.68
```

The Test Client VM sees the hub as its next hop. The address shown here can differ from the two IPs used for BGP peering.

## 7. Test connectivity from the existing VNet

Create a small Fedora VM on the primary CUDN. This example uses a temporary container disk and starts an HTTP server on TCP 8080. The test page includes the VM IP so you can identify the response.

```bash
cat <<EOF | oc apply -f -
apiVersion: kubevirt.io/v1
kind: VirtualMachine
metadata:
  name: bgp-test-vm
  namespace: bgp-test-vms
spec:
  runStrategy: Always
  template:
    metadata:
      annotations:
        network.kubevirt.io/addresses: '{"default":["${CUDN_VM_IP}"]}'
    spec:
      nodeSelector:
        workload: virt
      domain:
        resources:
          requests:
            memory: 2Gi
        devices:
          interfaces:
            - name: default
              binding:
                name: l2bridge
          disks:
            - name: root
              disk: {bus: virtio}
            - name: cloudinit
              disk: {bus: virtio}
      networks:
        - name: default
          pod: {}
      volumes:
        - name: root
          containerDisk:
            image: quay.io/containerdisks/fedora@sha256:1571d49ee43106e9c7cc4e9f487f6f885ee7c156dc5834fad87ad1e38768b778
        - name: cloudinit
          cloudInitNoCloud:
            userData: |
              #cloud-config
              write_files:
                - path: /srv/demo/index.html
                  content: "ARO Fedora bgp-test-vm ${CUDN_VM_IP}"
              runcmd:
                - systemd-run --unit=demo-http --property=DynamicUser=yes /usr/bin/python3 -m http.server 8080 --directory /srv/demo
                - if systemctl is-active --quiet firewalld; then firewall-cmd --add-port=8080/tcp; fi
EOF

oc wait -n bgp-test-vms vm/bgp-test-vm --for=condition=Ready --timeout=15m
oc get vmi -n bgp-test-vms -o wide
```

Allow time for cloud-init to start the HTTP server. Sign in to the Test Client VM and request the test page.

```bash
curl --noproxy '*' --max-time 10 -fsS http://10.201.0.3:8080/
```

The OpenShift VM should return the following response.

```text
ARO Fedora bgp-test-vm 10.201.0.3
```

The Test Client VM reached the OpenShift VM at its private IP. No OpenShift Service, Route or public IP was needed for the VM.

## 8. Verify the advertised routes on both router nodes

Back in the original Bash session, check that each router node advertises the same prefix to both hub IPs.

```bash
oc get pods -n openshift-frr-k8s -o wide
```

Find the `frr-k8s` pod running on each of the two compute nodes labeled `bgp_router=true`. Run the commands below for the first pod, then repeat with the second pod name.

```bash
FRR_POD="<frr-k8s-pod-name>"
oc exec -n openshift-frr-k8s "$FRR_POD" -c frr -- /usr/bin/vtysh \
  -c 'show bgp ipv4 unicast summary' \
  -c "show bgp ipv4 unicast neighbors $HUB_IP1 advertised-routes" \
  -c "show bgp ipv4 unicast neighbors $HUB_IP2 advertised-routes"
```

| What you see | What to check |
| --- | --- |
| A neighbor stays in Connect or Active | Check the compute node IP, hub connection ID, ASN, multihop and TCP 179 on the path. |
| Both peers receive the prefix but the Test Client VM has no route | Check hub route table association and propagation for both spokes. |
| The Test Client VM has a route but HTTP fails | Check the guest listener, network policies, security rules and forwarding on the hosting compute node as well as the routers. |
| Only some connections fail | Check each router path separately. A healthy BGP session confirms route exchange, but does not verify delivery to the guest. |

## 9. Testing with multiple CUDNs

We also tested two advertised CUDNs with four VMs distributed across three compute nodes, including a node without BGP peering.

VMs on both CUDNs could communicate with the Azure Test Client VM in both directions without SNAT or DNAT. Communication within the same CUDN was successful, while traffic between CUDNs remained blocked by default strict isolation.

## 10. Operational considerations

### IP forwarding and BGP recovery

BCC automatically restored NIC IP forwarding when it was disabled on a compute node. Connectivity to VMs hosted on the affected node was temporarily interrupted. Restarting FRR on one router node caused no observed interruption to VM connectivity.

### Router replacement

We tested router replacement with externally managed BGP peers using the following steps:

1. Create the replacement compute node and verify that its MachineSet supplies the `workload=virt` and `bgp_router=true` labels.
2. Verify that BCC enables forwarding on the replacement NIC and renders its FRR configuration.
3. Account for VM scheduling constraints, then retire the old node.
4. Create the replacement hub peer externally using the naming convention from step 3, then verify all four sessions and guest connectivity.
5. Confirm that the retired node and NIC no longer exist, remove the stale peer externally, and verify `CloudResourcesReconciled=True` and `BGPSessionsEstablished=True`.

With read-only hub access, BCC 1.2.1 attempted to delete the stale peer before creating the missing peer. Azure returned HTTP 403, and BCC did not attempt replacement-peer creation during that reconciliation. Forwarding and FRR configuration on the replacement node still reconciled.

Creating the replacement peer restored BGP connectivity, but BCC remained Degraded with `CloudResourcesReconciled=False` until the stale peer was removed. Healthy sessions therefore do not necessarily mean BCC is Ready. See the [BCC 1.2.1 reconciliation source](https://github.com/openshift/bgp-cloud-connector/blob/a0d088e5f1f5cc01ee91404d5ff3d851a0e3c3eb/internal/platform/azure/routeserver.go#L125-L174).

## 11. Clean up the test

**Azure mode cleanup warning:** BCC blocks configuration deletion while `BGPRouting` resources exist. It then attempts to delete peers matching its naming convention. Read-only hub access can leave deletion pending. Coordinate teardown with the networking team before deleting the cluster configuration.

To remove only the example, delete the test VM first. Delete the following network and namespace only if they are still dedicated to this test.

```bash
oc delete vm bgp-test-vm -n bgp-test-vms
oc delete bgprouting bgp-test-cudn
oc delete namespace bgp-test-vms
az network nic show-effective-route-table --ids "$TEST_CLIENT_NIC" \
  --query "value[?state=='Active'].[addressPrefix[0],nextHopType,nextHopIpAddress[0]]" -o tsv
```

Confirm the CUDN prefix disappears after convergence. Leave shared hub connections and other workloads in place.

## Optional appendix: Configure Manual mode

Manual mode is available when you want to supply the hub neighbors explicitly instead of using Azure discovery. The hub administrator still creates one peer per router, but the peer names do not have to follow BCC's Azure-mode convention. Manual mode does not discover or manage Azure peers and does not reconcile NIC forwarding.

Enable IP forwarding on both router NICs and every compute node that can host guests on an advertised network. Match each NIC to its compute node IP before updating it.

```bash
ROUTER_1_NIC="<router-1-nic-name>"
ROUTER_2_NIC="<router-2-nic-name>"
VM_COMPUTE_NIC="<forwarding-only-nic-name>"

az network nic update -g "$MANAGED_RG" -n "$ROUTER_1_NIC" \
  --ip-forwarding true --query enableIPForwarding
az network nic update -g "$MANAGED_RG" -n "$ROUTER_2_NIC" \
  --ip-forwarding true --query enableIPForwarding
az network nic update -g "$MANAGED_RG" -n "$VM_COMPUTE_NIC" \
  --ip-forwarding true --query enableIPForwarding
```

Set both virtual hub router IPs as neighbors. Enable eBGP multihop because the hub router is outside the compute subnet.

```bash
cat <<EOF | oc apply -f -
apiVersion: networking.openshift.io/v1beta1
kind: BGPCloudConfiguration
metadata:
  name: cluster
spec:
  platform: Manual
  routerNodeSelector:
    bgp_router: "true"
  bgp:
    localASN: ${LOCAL_ASN}
    livenessDetection: bgp-keepalive
    peerGroups:
      - nodeSelector:
          bgp_router: "true"
        neighbors:
          - address: "${HUB_IP1}"
            remoteASN: ${HUB_ASN}
            ebgpMultiHop: true
          - address: "${HUB_IP2}"
            remoteASN: ${HUB_ASN}
            ebgpMultiHop: true
EOF
```

Verify the sessions with the commands in step 5, then continue with the single-CUDN procedure. Do not switch a running environment between modes merely to enable forwarding; treat a mode change as a separately reviewed operation.

## Limitations

Testing was performed on ARO Standard with a service principal and an unsecured Standard vWAN hub. Secured hubs, AVS, ExpressRoute, VPN and MIWI configurations were not tested.

## References

- [Deploying BGP Cloud Connector on ARO](/experts/aro/bgp-cloud-connector/)
- [BCC Manual platform](https://github.com/openshift/bgp-cloud-connector/blob/eb6a822e21a3a70eed759e7ae9b3816d01edf488/docs/manual-platform.md)
- [BCC 1.2.1 Azure peer reconciliation](https://github.com/openshift/bgp-cloud-connector/blob/a0d088e5f1f5cc01ee91404d5ff3d851a0e3c3eb/internal/platform/azure/routeserver.go#L125-L174)
- [BGP peering with a virtual hub](https://learn.microsoft.com/en-us/azure/virtual-wan/scenario-bgp-peering-hub)
- [Configure BGP peering with a virtual hub router](https://learn.microsoft.com/en-us/azure/virtual-wan/create-bgp-peering-hub-powershell)
- [Azure CLI virtual hub connections](https://learn.microsoft.com/en-us/cli/azure/network/vhub/connection)
- [Azure CLI virtual hub BGP connections](https://learn.microsoft.com/en-us/cli/azure/network/vhub/bgpconnection)

## Terminology

<details>
<summary>Show networking terms and lab examples</summary>

| Term | What it means in this guide |
| --- | --- |
| Test Client VM | The Azure VM in a separate VNet that sends the test request. Its IP is `10.202.0.4`. |
| Guest VM | The VM running inside OpenShift Virtualization on ARO that answers the request. Its IP is `10.201.0.3`. |
| vWAN hub | The Azure Virtual WAN routing hub that connects the Test Client VM’s network to the ARO network. |
| Spoke VNet | An Azure virtual network connected to the hub. The lab uses one spoke for ARO and another for the Test Client VM. |
| Hub VNet connection | The Azure resource that links a spoke to the hub. The hub uses the ARO connection ID to identify which spoke contains the BGP peers. |
| CUDN (ClusterUserDefinedNetwork) | An OpenShift network shared by selected namespaces. In this example it provides the Guest VM’s primary Layer 2 network. |
| Prefix | A range of IP addresses written in CIDR notation. The prefix `10.201.0.0/16` includes the Guest VM’s IP, `10.201.0.3`. |
| BGP (Border Gateway Protocol) | The protocol routers use to announce which IP prefixes they can reach and withdraw routes when they are no longer available. |
| ASN (Autonomous System Number) | Identifies a routing domain in BGP. The ARO speakers use `65001` and the lab hub uses `65515`. |
| BCC (BGP Cloud Connector) | The OpenShift Operator that configures BGP on selected compute nodes and creates the VM network and route advertisements from a `BGPRouting` resource. |
| FRR (FRRouting) | The routing software on each router node that exchanges BGP updates with the hub. |
| BGP peer | A router configured as a BGP neighbor. On the Azure side, you create one peer entry per ARO router node. |
| BGP session | A live connection between two BGP neighbors. Each of the two router nodes connects to both hub router IPs, giving four sessions. |
| Router node (BGP speaker) | An ARO compute node that advertises the CUDN prefix and can receive traffic from the hub for the Guest VM. |
| Forwarding-only compute node | An ARO compute node that can host a Guest VM and forward its traffic without establishing BGP sessions. |
| NIC IP forwarding | An Azure network interface setting that lets a compute node handle packets with a source or destination IP belonging to a Guest VM. |
| OVN-Kubernetes | The OpenShift network plugin that delivers traffic to the Guest VM, even when it runs on a different compute node from the one that received the packet. |

</details>
