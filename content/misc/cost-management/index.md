---
date: '2023-03-29'
title: Cost Management for Azure Red Hat OpenShift
description: Connect an ARO cluster and its Azure subscription to cost management, then create a cost model so project rows show Azure cost.
tags: ["ARO", "Miscellaneous"]
authors:
  - Charlotte Fung
  - Nerav Doshi
---

Red Hat Lightspeed cost management is included with your Red Hat subscription. It collects OpenShift usage from the Cost Management Metrics Operator and Azure cost from a daily billing export, then a cost model splits that cost across projects.

This guide is the ARO path:

1. Install the operator and register the cluster as a Red Hat integration.
2. Add an unfiltered Azure integration whose export is scoped to the subscription.
3. Create a cost model that distributes Azure cost by CPU, with no extra price list.
4. Mark the operator namespace as a platform project so its cost is spread onto user projects.

Screenshots below are examples. Use your own cost model, integration, and project names. The manifest uses `my-aro-cluster` for the OpenShift integration and `my-aro-cost-model` for the cost model.

Official procedures:

* [Integrating OpenShift Container Platform data into cost management](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/html-single/integrating_openshift_container_platform_data_into_cost_management/index)
* [Integrating Microsoft Azure data into cost management](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/html-single/integrating_microsoft_azure_data_into_cost_management/index)

## Prerequisites

* An ARO cluster. See the [ARO quickstart](/experts/aro/quickstart/) if you still need to create one.
* Cluster-admin on that cluster.
* Cloud Administrator on the Red Hat Hybrid Cloud Console, so you can create integrations and a service account.
* Cost Administrator or Cost Price List Administrator, so you can create the cost model.
* Organization Administrator or Cost Price List Administrator, if you will enable or map tags.
* Cost Management Metrics Operator **4.5.2 or later** on the `stable` channel. 4.5.2 is the build in that channel as of 2026-12-10. Automatic approval installs newer stable builds after that.
* Azure permission to create a storage account, a cost export, a service principal, and a Cost Management Reader role assignment on the subscription.

{{% alert state="warning" %}}
Basic authentication no longer works. Use `service-account` or `token`. Token auth reads the cluster pull secret and fails when that secret has no console.redhat.com token. On ARO, use a service account.
{{% /alert %}}

## Install the Cost Management Metrics Operator

1. Log in to the OpenShift web console as a cluster-admin.
1. Open **Software Catalog**. On OpenShift 4.18 or earlier, open **OperatorHub**.
1. Search for **Cost Management Metrics Operator** and select it.
1. Click **Install**.
1. Set the install options:

   * **Update channel**: `stable`
   * **Version**: `4.5.2` or later
   * **Installation mode**: A specific namespace on the cluster
   * **Installed namespace**: `costmanagement-metrics-operator` (create the project if the page offers to)
   * **Update approval**: `Automatic`

1. Click **Install**. **Operators > Installed Operators** should show **Succeeded**. The version is **4.5.2** or a newer build on `stable`.

```bash
oc get csv -n costmanagement-metrics-operator \
  -o custom-columns=NAME:.metadata.name,VERSION:.spec.version,PHASE:.status.phase
```

`PHASE` is `Succeeded`. `VERSION` is `4.5.2` or newer.

## Authenticate with a service account

The service account that the operator uses must be in a group with the **Cloud Administrator** role. A missing role shows up later as `401 Unauthorized Action: Missing RBAC permissions` when `create_source` runs.

1. In the Hybrid Cloud Console, open the gear menu and go to **Settings > Identity & Access Management > Service Accounts**.
1. Click **Create service account**. The name must start with a letter, end with a letter or number, and contain only letters, numbers, and hyphens.
1. Copy the client ID and client secret before you close the dialog. The secret is not shown again.
1. Open **User Access > Groups**, open a group that has **Cloud Administrator**, and add the service account on the **Service Accounts** tab.

## Apply the metrics config

The operator namespace must exist before you apply this. `source.name` is the integration name on the **Red Hat** tab. `create_source: true` creates that integration. Set `create_source: false` if the integration already exists and put its existing name in `source.name`.

`upload_cycle` is minutes between uploads of a finished hour. The operator default is 360. The manifest below uses 60 so the first project rows show up sooner. `check_cycle` is minutes between source-registration retries (operator default 1440). It does not control how often usage is uploaded.

```bash
oc apply -f - <<'EOF'
apiVersion: v1
kind: Secret
metadata:
  name: service-account-auth-secret
  namespace: costmanagement-metrics-operator
type: Opaque
stringData:
  client_id: "<CLIENT_ID>"
  client_secret: "<CLIENT_SECRET>"
---
apiVersion: costmanagement-metrics-cfg.openshift.io/v1beta1
kind: CostManagementMetricsConfig
metadata:
  name: costmanagementmetricscfg-sample
  namespace: costmanagement-metrics-operator
spec:
  api_url: https://console.redhat.com/
  authentication:
    type: service-account
    secret_name: service-account-auth-secret
    token_url: https://sso.redhat.com/auth/realms/redhat-external/protocol/openid-connect/token
  packaging:
    max_reports_to_store: 30
    max_size_MB: 100
  prometheus_config:
    collect_previous_data: true
    context_timeout: 120
    disable_metrics_collection_cost_management: false
    disable_metrics_collection_resource_optimization: false
    service_address: https://thanos-querier.openshift-monitoring.svc:9091
  source:
    check_cycle: 5
    create_source: true
    name: my-aro-cluster
    sources_path: /api/sources/v1.0/
  upload:
    ingress_path: /api/ingress/v1/upload
    upload_cycle: 60
    upload_toggle: true
    validate_cert: true
EOF
```

You can create the same object from **Installed Operators > Cost Management Metrics Operator > CostManagementMetricsConfig > Create CostManagementMetricsConfig**, then set `authentication.type` to `service-account` and `authentication.secret_name` to the secret above. The console form defaults to `type: token`.

## Confirm the upload

Open the `costmanagementmetricscfg-sample` YAML and check `status` before you create a cost model. The assign step lists the cluster only after `source.source_defined` is true and the last upload is `202 Accepted`.

```yaml
status:
  prometheus:
    prometheus_configured: true
    prometheus_connected: true
    service_address: https://thanos-querier.openshift-monitoring.svc:9091
  source:
    source_defined: true
  upload:
    last_upload_status: 202 Accepted
    upload: true
```

```bash
oc get costmanagementmetricsconfig costmanagementmetricscfg-sample \
  -n costmanagement-metrics-operator \
  -o jsonpath='upload={.status.upload.last_upload_status}{"\n"}prometheus_connected={.status.prometheus.prometheus_connected}{"\n"}source_defined={.status.source.source_defined}{"\n"}'
```

On a large cluster the first ingest can run the operator out of memory. Raise the operator pod memory limit to at least 2Gi for that ingest, then lower it.

The new integration should show **Available** under the gear menu, **Settings > Integrations > Red Hat**.

## Add the Azure integration

Cost management reads a CSV that Azure writes every day. Use the unfiltered integration. A filtered integration (an Azure Function that rewrites the CSV) is a different procedure. Follow only one of them. Filtered steps are in the [Azure integration guide](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/html-single/integrating_microsoft_azure_data_into_cost_management/index).

You need **Cloud Administrator** on the Hybrid Cloud Console. The storage account must accept public network access from Red Hat, or the export never arrives. If the account is limited to private endpoints or selected networks, allow the Hybrid Cloud Console IP ranges from that same Azure guide.

{{% alert state="warning" %}}
Scope the export to the **subscription**. The VMs, disks, load balancers, and public IPs are in the ARO managed resource group (`*-managed`). An export of only the cluster resource group is a header-only CSV, and project cost stays at `$0.00`. An ARO deny assignment blocks creating an export inside the managed resource group. A subscription export also includes every other resource group in that subscription. Use a filtered integration if that subscription is shared and those other groups must stay out of cost management.
{{% /alert %}}

### Start the wizard and set the scope

1. Open the gear menu, then **Settings > Integrations**.
1. On the **Cloud** tab, click **Add integration**.
1. Select **Microsoft Azure** and click **Next**.
1. Enter a name and click **Next**.
1. Select **Cost management** and click **Next**.
1. On **Specify cost export scope**, select **I am OK with sending the default data to Cost Management**. Select **Include RHEL usage** only if you are also registering RHEL usage billing.
1. Set the scope to **Subscription**. Copy the command the wizard generates, run it in Azure Cloud Shell, and paste the returned value into **Cost export scope**. Click **Next**.

Subscription is the scope that can see the managed resource group. Resource group scope cannot.

### Storage account

Create a storage account in a resource group you control (a group you create for cost data, or another group you can write to). Do not put it in the managed resource group.

1. In the Azure portal, search for **storage**, open **Storage accounts**, and click **Create**.
1. Create or select a resource group, for example `cost-data-group`.
1. Set a storage account name that is unique in Azure, for example `costdata`.
1. Review and create the account. Wait until it is **Available**.
1. Back in the integration wizard, paste the resource group name and storage account name, then click **Next**.

CLI equivalent:

```bash
az group create \
  --name cost-data-group \
  --location eastus

az storage account create \
  --name <account-name> \
  --resource-group cost-data-group \
  --location eastus \
  --sku Standard_LRS \
  --kind StorageV2
```

Leave the account's public network access open to Red Hat, or add the Hybrid Cloud Console IP allowlist. Anonymous blob access can stay disabled. That setting is separate from the firewall.

### Daily export

1. In the Azure portal, search for **cost exports** and click **Create**.
1. Under **Select a template**, click **Cost and usage (actual)**.
1. Select the same subscription and the storage account from the previous step.
1. Set **Format** to **CSV**.
1. Set **Compression type** to **None** or **Gzip**.
1. Save the export name and directory, then click **Create**. The export should show **Active**.
1. Return to the wizard, fill in the **Daily export** fields from that export, and click **Next**.

The first file can take up to 24 hours. Cost management does not backfill days from before the export existed.

### Subscription ID and roles

1. In Azure Cloud Shell:

   ```bash
   az account show --query "{subscription_id: id}"
   ```

1. Paste the `subscription_id` into the wizard and click **Next**.
1. On **Roles**, copy the `az ad sp create-for-rbac` command from the wizard and run it in Cloud Shell. Do not reuse a command from another integration. The wizard fills in the scope.
1. Paste the returned client ID, secret, and tenant into the wizard.
1. Copy the second `az` role-assignment command from the wizard and run it. That assigns **Cost Management Reader** at the scope you picked.
1. Click **Next**, review, and click **Add**.

The Azure integration should show **Available** on **Settings > Integrations > Cloud**.

![Integrations. The Cloud tab is Azure billing. The Red Hat tab is the cluster.](./images/08-integrations-cloud-tab.png)

![Cloud tab filtered to the Azure integration. Status is Available.](./images/09-azure-integration.png)

![Red Hat tab filtered to the cluster integration. Status is Available.](./images/10-openshift-integration.png)

## Create the cost model

Usage rows show up only after a cost model is assigned to the cluster integration. Azure billing is the price. Leave the price-list step empty.

Effective usage for an hour is the greater of pod usage and pod request.

1. Open [Cost Management settings](https://console.redhat.com/openshift/cost-management/settings). The menu path is **OpenShift > Fleet management > Cost Management > Settings**.
1. On **Cost models**, click **Create cost model**.

![Cost management settings. Create cost model is on the Cost models tab.](./images/01-settings-tabs.png)

### Enter information

| Field | Value |
| --- | --- |
| **Name** | A name for this model, for example `my-aro-cost-model` |
| **Description** | Optional. Record the cluster integration name and that distribution is CPU with no sample rates. |
| **Integration** | **Red Hat OpenShift Container Platform** |
| **Currency** | USD |

**Next** stays disabled until **Name** and **Integration** are set.

![Name on the first wizard step.](./images/11-wizard-name.png)

![Integration list. Choose Red Hat OpenShift Container Platform. Leave currency as USD.](./images/12-wizard-integration-type.png)

### Price lists

Leave every box unchecked and click **Next**.

{{% alert state="warning" %}}
A price list here is a charge on top of Azure. Sample rates of `2` per core-hour and `1` per GiB-hour price platform pods at about $77/hour on a 3 x `Standard_D8s_v3` plus 3 x `Standard_D4s_v3` cluster. Add a price list later, from **Settings > Price lists**, only when you want that extra charge. Currency must match the cost model.
{{% /alert %}}

### Markup

Leave **Markup (+)** selected and the rate at `0`. Markup does not change costs that come from a price list.

![Markup (+) at 0%.](./images/13-wizard-markup.png)

### Distribution

Select **CPU**. **Memory** splits the same costs by effective memory instead.

Leave all five **Distribute these costs to pods** boxes checked:

| Checkbox | What lands on user projects |
| --- | --- |
| **Platform overhead** | `openshift-*`, `kube-*`, and any project you add under **Platform projects** |
| **Worker unallocated** | Worker capacity not consumed by requests or usage |
| **Network unattributed** | Ingress and egress not tied to a project |
| **Storage unattributed** | Disk capacity not claimed by a PVC |
| **GPU unallocated** | Unused GPU. No effect when the cluster has no GPUs |

![CPU selected, all five distribute boxes checked.](./images/14-wizard-distribution.png)

With distribution on, platform and worker-unallocated cost is spread by effective usage:

```text
distributed platform cost
  = (user project effective usage / sum of user project effective usage) * platform cost

distributed worker unallocated cost
  = (user project effective usage / sum of user project effective usage) * worker unallocated cost
```

Clearing a box keeps that category as its own line. **Do not distribute** shows each platform project on its own, and worker unallocated appears as its own project.

### Assign the integration

Filter **Name** to this cluster's integration and check only that row. **Select all** assigns every OpenShift integration in the org.

A row whose **Cost model assigned** column already has a name cannot be selected. If the row is missing, the integration does not exist yet or the last upload is not `202 Accepted`. Check the service account's **Cloud Administrator** role if source creation failed.

![Assign step filtered to one cluster integration. A box is disabled when another cost model already owns that integration. On a first create the column is empty and the box is enabled.](./images/15-wizard-assign.png)

### Review

| Item | Expected |
| --- | --- |
| Integration type | Red Hat OpenShift Container Platform |
| Currency | USD |
| Price lists | none |
| Markup | 0 |
| Distribution | CPU |
| Distribute | platform, worker unallocated, network, storage, GPU |
| Integration | this cluster only |

![Review. Name, USD, no price list, markup 0.](./images/16-wizard-review.png)

![Review. CPU distribution and the distribute lines.](./images/17-wizard-review-distribution.png)

Click **Create**.

![The new cost model on the Cost models tab, with one OpenShift integration.](./images/02-cost-model-row.png)

![Cost model detail. Currency USD.](./images/03-cost-model-detail.png)

![Integrations tab on the cost model. The cluster integration is assigned, and Operator version is Up to date.](./images/04-saved-integration.png)

**Operator version** on that tab should read **Up to date**. That means cost management accepted the last report from the operator that is installed, including a stable build newer than 4.5.2. The timestamp under it is that report. If it does not say **Up to date**, upgrade on the `stable` channel and wait for the next `202 Accepted` upload.

## Add the operator namespace to platform projects

`openshift-*` and `kube-*` are already platform projects. Their checkboxes are disabled. Any other namespace with pods, including `costmanagement-metrics-operator`, is a user project until you add it. Until you do, that namespace takes a share of distributed cost.

The name shows up in the picker only after an upload that contains the namespace has been processed.

1. Open [Cost Management settings](https://console.redhat.com/openshift/cost-management/settings) and select **Platform projects**.
1. Click **Add projects** and select `costmanagement-metrics-operator` on this cluster's integration.
1. Save. The change applies to the current month within 24 hours.

The added row is labeled **Platform**. On **Cost Management > OpenShift** its cost is 0, and user projects keep the distributed share.

![Platform projects. A project with an empty group is still a user project.](./images/05-platform-projects.png)

## Read project cost

Open [Cost Management > OpenShift](https://console.redhat.com/openshift/cost-management/ocp). Group by **Project**, then filter **Project** / **includes** / the namespace.

Look up namespaces on this OpenShift page. **Cloud > Data details** is the Azure CSV pipeline.

![Project filter.](./images/06-openshift-filter.png)

![Project row. Cost stays $0.00 until Azure cost rows exist for the namespace.](./images/07-openshift-cost-demo.png)

A row of `$0.00` means usage arrived and Azure cost has not been matched yet. An empty namespace has no row. A new namespace appears in the next completed hour after `upload_cycle`, then 15 to 60 minutes after `202 Accepted`.

To see ARO service cost, open Cost Explorer, set **Perspective** to **Microsoft Azure filtered by OpenShift**, and set **Group by** to **Service**. Virtual machine license rows are the license fees on the ARO nodes.

Upload health:

1. **Cost Management > OpenShift** is cluster metrics. **Microsoft Azure** is billing.
1. On the integration, green is **Complete** and yellow is **Incomplete**.
1. Open **View all**, then **Data details**. A paused or incomplete component, or a complete timestamp older than two weeks, is a support case under **Help > Open a support case**.

## How long data takes

| What you are waiting for | When it shows |
| --- | --- |
| OpenShift project row | A finished hour, then `upload_cycle` (60 minutes in the manifest above, operator default 360), then 15 to 60 minutes after `202 Accepted`. A new namespace is about 1 to 2 hours after its pods run through a completed hour. |
| Price list or markup change | 15 to 60 minutes. Current month only. |
| Platform projects change | Up to 24 hours |
| First Azure CSV | Up to 24 hours. The export runs daily. |
| Console ingest of that CSV | The same day the blob exists |
| Dollar amounts | 24 to 72 hours, depending on when Azure finalizes the bill. A header-only CSV leaves finalization pending and the project column at `$0.00`. |

## Labels and Azure tags

Cost management attaches Azure charges to projects and pods with labels and tags. Matching is case insensitive. `APP: Cost-Management` on Azure matches `app: cost-management` on OpenShift.

Inheritance:

* Cluster and node labels are inherited by projects and PVCs.
* Node and project labels are inherited by pods.
* A key already set on the child is kept. `app: costpod1` on a pod is not replaced by `app: cost-project` on the project. The same rule applies from node to project.

Match order:

1. **Azure VM instance ID.** Prometheus reports the instance ID, which links the VM to the node. VMs matched this way are split by each project's consumption.
2. **Reserved keys** `openshift_cluster`, `openshift_node`, and `openshift_project`, ahead of custom tags. `openshift_cluster: dev-cluster` matches the integration named `dev-cluster`.
3. **Custom tags**, such as `team: engineering` on both the Azure resource and the namespace.

An Azure tag that matches several projects is split evenly across them.

Use the stricter limit when the same key is used on Azure and OpenShift.

| | Microsoft Azure | OpenShift |
| --- | --- | --- |
| Name | Tags (`Name`, `Value`) | Labels (`Key`, `Value`). Key is `prefix/name`. Prefix is a DNS subdomain. |
| Empty value | Yes | Yes |
| One value per key | Yes | Yes |
| Case sensitive | No | Yes |
| Limit per resource | 50 (15 for storage) | N/A |
| Max key length | 512 (128 for storage) | 253 prefix / 63 name |
| Max value length | 256 | 63 |
| Characters | Tag names cannot contain less-than, greater-than, `%`, `&`, backslash, `?`, or `/` | Name starts and ends with a letter or digit. Hyphen, underscore, and period are allowed in the middle. |
| Reserved | Not every resource type supports tags. Tags on a resource group are not inherited by the resources in it. | `kubernetes.io/` and `k8s.io/` are reserved. |

Enabled tags are capped at 200 per account. Disable tags you do not group by.

**Tags and labels** is on the [cost management settings page](https://console.redhat.com/openshift/cost-management/settings).

* **Enable tags and labels** selects which tags are active. **Disable tags** turns the selection off.
* **Map tags and labels > Create a tag mapping** groups child keys under one parent. Select the child tags, **Next**, select the parent, **Next**, **Create tag mapping**.

Each resource has one value per key. If child `app: foo` maps to parent `App` and the resource already has `App: bar`, cost management keeps `App: bar` and drops `app: foo`.

## Amazon Web Services

ROSA and self-managed OpenShift on AWS use the same cost model flow after the cluster integration exists. In the Hybrid Cloud Console open **Settings > Integrations > Create Integration > Cloud**, select **Amazon Web Services**, and on **Select configuration** choose **Manual configuration**. The recommended mode is for other workflows. Then select **Cost management**, point the wizard at an S3 bucket, and create a **Legacy CUR export** (include resource IDs, hourly).

Follow [Integrating Amazon Web Services (AWS) data into cost management](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/html-single/integrating_amazon_web_services_aws_data_into_cost_management/index).

## Next steps

* [Set up a cost model](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/configure-cost_mod_setting_up)
* [Understand cost distribution](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/configure-understanding_cost_distribution)
* [Add OpenShift projects](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/configure-adding_openshift_projects)
* [Verify cost data uploads](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/observe-verifying_cost_model_data)
* [How cost management associates tags](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/configure-how_cost_associates_tags)
* [Limiting access to cost management resources](https://docs.redhat.com/en/documentation/cost_management_service/1-latest/html-single/limiting_access_to_cost_management_resources/index)

Overview video: [Cost Management for OpenShift on YouTube](https://www.youtube.com/watch?v=JzT2HA9P5vE).
