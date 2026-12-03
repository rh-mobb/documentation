---
date: '2026-11-20'
title: Configuring Custom Web Console and Downloads Routes on ARO (HCP)
tags: ["ARO", "ARO HCP"]
authors:
  - Kevin Collins
  - Nicholas Morey
validated_version: "5.0"
---

Azure Red Hat OpenShift with hosted control plane serves the web console and CLI downloads page on generated hostnames such as `console-openshift-console.apps.aro.cluster.<id>.<region>.aroapp-hcp.io`. This guide replaces them with hostnames in a domain you control, for example `console.aro.example.com` and `downloads.aro.example.com`, using a Let's Encrypt certificate and DNS records in an Azure DNS zone. Microsoft Entra ID sign-in to the console continues to work on the custom hostname.

The guide covers an ARO (HCP) cluster on OpenShift 5.x that uses Microsoft Entra ID as its external authentication provider and will work with other external authentication providers.

{{% alert state="info" header="Azure Public DNS Zone" %}}
This guide also uses a public DNS zone but the same steps will also work with a private DNS zone.
{{% /alert %}}


{{% alert state="info" header="Azure DNS is an example" %}}
This guide uses Azure DNS for the DNS records and for Let's Encrypt domain validation. Any DNS provider works: create `A` records for both hostnames that point to the router address from [Get the router address](#get-the-router-address), and obtain a certificate for both hostnames from any certificate authority, for example by using the certbot DNS plugin for your provider.
{{% /alert %}}


![ARO (HCP) custom console and downloads architecture: a browser resolves the custom console and downloads hostnames through the Azure DNS public zone to the public IP of the default router, which routes to the console and downloads routes in the openshift-console namespace. Console sign-in redirects to Microsoft Entra ID and back to the custom console hostname.](ARO_HCP_Custom_Console_Architecture.png)

## Prerequisites

### Cluster

* An ARO (HCP) cluster running OpenShift 5.x, deployed by following the [ARO (HCP) Quickstart](/experts/aro/quickstart-hcp/), including its [Configure OIDC authentication for console access](/experts/aro/quickstart-hcp/#configure-oidc-authentication-for-console-access) section. The console must already be reachable on its default hostname with Microsoft Entra ID sign-in.
* Permission to update the Microsoft Entra application registration created by the quickstart.

### Azure DNS zone

* An Azure DNS zone, in the same Azure subscription as the cluster, that is delegated from its parent domain, so that it is authoritative on the internet for the domain you use. The custom hostnames in this guide are created inside that zone, and certbot validates them through it.
* The **DNS Zone Contributor** role, or equivalent permissions, on that zone for the Azure CLI identity you are signed in with. certbot uses your Azure CLI sign-in to create its temporary validation records.

### Tools

Run all commands in `bash`. On macOS, start a `bash` session first if your default shell is `zsh`.

* Azure CLI 2.93.0 or later and the OpenShift CLI (`oc`), installed as described in the [quickstart prerequisites](/experts/aro/quickstart-hcp/#prerequisites). Sign in with `az login` to the subscription that contains the cluster.
* `curl` and `openssl`.
* Python 3.12, used to run certbot in its own virtual environment

    macOS:

    ```bash
    brew install python@3.12
    ```

    RHEL 9 or later:

    ```bash
    sudo dnf install -y python3.12
    ```

    Confirm the interpreter is available:

    ```bash
    python3.12 --version
    ```

### Cluster permissions

Before running these commands, sign in to the ARO (HCP) cluster with a user that has `cluster-admin` permissions or equivalent access to the resources used in this guide. Check your identity:

```bash
oc auth whoami
```

If you have `cluster-admin` access, you can skip the permission checks below. If you use a scoped role, run the loop to confirm you have the permissions needed for this guide.

Each entry specifies a verb, a resource, and either its namespace or `cluster` for a cluster-scoped resource. The loop uses `--all-namespaces` for cluster-scoped resources to avoid warnings about the current namespace:

```bash
for check in \
  "create secrets openshift-config" \
  "create routes.route.openshift.io openshift-console" \
  "patch consoles.operator.openshift.io/cluster cluster" \
  "get services/router-default openshift-ingress" \
  "get services/downloads openshift-console" \
  "get consoles.operator.openshift.io/cluster cluster" \
  "get configmaps/console-config openshift-console" \
  "get deployments.apps/console openshift-console" \
  "list deployments.apps/console openshift-console" \
  "watch deployments.apps/console openshift-console" \
  "get routes.route.openshift.io/console-custom openshift-console" \
  "get routes.route.openshift.io/downloads-custom-domain openshift-console" \
  "get consoleclidownloads.console.openshift.io/oc-cli-downloads cluster" \
  "get clusteroperators.config.openshift.io/console cluster"; do
  read -r verb resource scope <<< "${check}"
  printf '%s %s (%s): ' "${verb}" "${resource}" "${scope}"
  if [ "${scope}" = "cluster" ]; then
    oc auth can-i "${verb}" "${resource}" --all-namespaces
  else
    oc auth can-i "${verb}" "${resource}" --namespace "${scope}"
  fi
done
```

Every labeled check should end in `yes` before you continue.

### Environment variables

Replace the example values with your own. Set `AZR_RESOURCE_GROUP`, `AZR_CLUSTER`, and `KUBECONFIG` to the values you used in the quickstart. `CUSTOM_DOMAIN` must be the zone name or a subdomain of it.

```bash
export AZR_RESOURCE_GROUP=aro-rg               # resource group of the cluster
export AZR_CLUSTER=aro-cluster                 # cluster name
export AZR_DNS_RESOURCE_GROUP=dns-rg           # resource group of the Azure DNS zone
export AZR_DNS_ZONE=example.com                # Azure DNS public zone name
export CUSTOM_DOMAIN=aro.example.com           # domain for the custom hostnames: AZR_DNS_ZONE or a subdomain of it
export LE_EMAIL=you@example.com                # Let's Encrypt account email
export CONSOLE_HOST="console.${CUSTOM_DOMAIN}"
export DOWNLOADS_HOST="downloads.${CUSTOM_DOMAIN}"
export CONSOLE_RECORD="${CONSOLE_HOST%.${AZR_DNS_ZONE}}"
export DOWNLOADS_RECORD="${DOWNLOADS_HOST%.${AZR_DNS_ZONE}}"
export CERTBOT_DIR="${HOME}/certbot-${AZR_CLUSTER}"
export TLS_CERT="${CERTBOT_DIR}/config/live/${CONSOLE_HOST}/fullchain.pem"
export TLS_KEY="${CERTBOT_DIR}/config/live/${CONSOLE_HOST}/privkey.pem"
```

`TLS_CERT` and `TLS_KEY` are the paths where certbot saves the certificate and key in a later step.

`CONSOLE_RECORD` and `DOWNLOADS_RECORD` are the record names relative to the zone, for example `console.aro` in the zone `example.com`. Confirm that both hostnames are inside the zone:

Look up the Azure DNS zone resource ID. The query matches only a public zone with exactly the name in `AZR_DNS_ZONE`:

```bash
export DNS_ZONE_ID=$(az network dns zone list \
  --resource-group "${AZR_DNS_RESOURCE_GROUP}" \
  --query "[?name=='${AZR_DNS_ZONE}' && zoneType=='Public'].id" \
  --output tsv)
test "$(printf '%s' "${DNS_ZONE_ID}" | wc -w)" -eq 1 \
  && echo "DNS_ZONE_ID=${DNS_ZONE_ID}" \
  || echo "ERROR: expected exactly one public zone named ${AZR_DNS_ZONE} in ${AZR_DNS_RESOURCE_GROUP}"
```

Retrieve the client ID of the Microsoft Entra ID application that the cluster uses for console authentication.

```bash
export CLIENT_ID=$(az aro hcp cluster external-auth list \
--resource-group "${AZR_RESOURCE_GROUP}" \
--cluster-name "${AZR_CLUSTER}" \
--query "[0].properties.clients[?component.name=='console'].clientId | [0]" \
--output tsv)
echo "CLIENT_ID=${CLIENT_ID}"


Look up the default console URL, which is used for the Entra application redirect URIs:

```bash
export CONSOLE_URL=$(az aro hcp cluster show \
  --resource-group "${AZR_RESOURCE_GROUP}" \
  --name "${AZR_CLUSTER}" \
  --query properties.console.url --output tsv)
printf 'CONSOLE_URL=%s\n' "${CONSOLE_URL}"
```

Continue only if the three checks print values rather than an error and `CONSOLE_URL` is not empty.

## Get the router address

The default router publishes the console and downloads routes through an Azure load balancer with a public IP address. The custom hostnames point to this address.

```bash
export ROUTER_IP=$(oc -n openshift-ingress get service router-default \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf 'ROUTER_IP=%s\n' "${ROUTER_IP}"
```

Confirm that the value is a public IP address and not empty.

## Request a TLS certificate

{{% alert state="info" header="Automate certificate management" %}}
This guide uses the certbot CLI for convenience and should feel familiar if you manage certificates through external processes. For ongoing certificate management, we recommend configuration as code where possible. The supported [cert-manager Operator for Red Hat OpenShift](https://catalog.redhat.com/en/software/container-stacks/detail/64f1ad6f3af5362f09c9ce16) enables declarative certificate management, automatic certificate renewal, and automatic ACME DNS-01 challenge management when configured with your DNS provider and the required permissions.
{{% /alert %}}

certbot proves domain ownership to Let's Encrypt by creating temporary TXT records in the Azure DNS zone through the `certbot-dns-azure` plugin.

1. Install certbot and the Azure DNS plugin in a virtual environment

    The version limits keep the plugin's dependencies compatible: `certbot-dns-azure` 2.6.1 does not work with `azure-mgmt-dns` 9 or with `pyOpenSSL` 26.

    ```bash
    mkdir -p "${CERTBOT_DIR}"
    python3.12 -m venv "${CERTBOT_DIR}/venv"
    "${CERTBOT_DIR}/venv/bin/pip" install --upgrade pip
    "${CERTBOT_DIR}/venv/bin/pip" install "certbot-dns-azure==2.6.1" "azure-mgmt-dns<9" "pyopenssl<26"
    "${CERTBOT_DIR}/venv/bin/certbot" plugins 2>/dev/null | grep dns-azure
    ```

    The last command prints `* dns-azure`.

1. Create the plugin configuration file

    The configuration tells the plugin to use your Azure CLI sign-in and maps the zone name to its resource ID. The unquoted `EOF` delimiter makes the shell substitute the variable values into the file.

    ```bash
    printf '%s\n' \
      "dns_azure_use_cli_credentials = true" \
      'dns_azure_environment = "AzurePublicCloud"' \
      "dns_azure_zone1 = ${AZR_DNS_ZONE}:${DNS_ZONE_ID}" \
      > "${CERTBOT_DIR}/azure.ini"
    chmod 600 "${CERTBOT_DIR}/azure.ini"
    cat "${CERTBOT_DIR}/azure.ini"
    ```

1. Request one certificate that covers both hostnames

    The `--config-dir`, `--work-dir`, and `--logs-dir` options keep certbot files in `CERTBOT_DIR` so that `sudo` is not required.

    ```bash
    "${CERTBOT_DIR}/venv/bin/certbot" certonly \
      --authenticator dns-azure \
      --dns-azure-config "${CERTBOT_DIR}/azure.ini" \
      --preferred-challenges dns \
      --config-dir "${CERTBOT_DIR}/config" \
      --work-dir "${CERTBOT_DIR}/work" \
      --logs-dir "${CERTBOT_DIR}/logs" \
      --cert-name "${CONSOLE_HOST}" \
      -d "${CONSOLE_HOST}" \
      -d "${DOWNLOADS_HOST}" \
      --agree-tos \
      --non-interactive \
      --email "${LE_EMAIL}"
    ```

1. Confirm that the certificate covers both hostnames

    ```bash
    openssl x509 -in "${TLS_CERT}" -noout -text | grep -A1 "Subject Alternative Name"
    openssl x509 -in "${TLS_CERT}" -noout -enddate
    ```

    The output lists both `DNS:` names and the expiry date, 90 days from issue.

## Create the DNS records

1. Create an `A` record for each hostname that points to the router address

    These commands assume that no record sets with these names exist yet. `add-record` adds the address to an existing record set instead of replacing it.

    ```bash
    for record in "${CONSOLE_RECORD}" "${DOWNLOADS_RECORD}"; do
      az network dns record-set a add-record \
        --resource-group "${AZR_DNS_RESOURCE_GROUP}" \
        --zone-name "${AZR_DNS_ZONE}" \
        --record-set-name "${record}" \
        --ipv4-address "${ROUTER_IP}" \
        --ttl 300 \
        --output none
    done
    ```

1. Confirm the records

    ```bash
    for record in "${CONSOLE_RECORD}" "${DOWNLOADS_RECORD}"; do
      az network dns record-set a show \
        --resource-group "${AZR_DNS_RESOURCE_GROUP}" \
        --zone-name "${AZR_DNS_ZONE}" \
        --name "${record}" \
        --query "[fqdn, ARecords[0].ipv4Address]" --output tsv
    done
    ```

    Each record shows its fully qualified name followed by the value of `ROUTER_IP`.

## Allow sign-in on the custom console hostname

Add the custom console callback URL to the Entra application's redirect URIs. The command replaces the full list, so it also includes the two redirect URIs registered by the quickstart: the default console callback and `http://localhost:8000` for CLI sign-in.

```bash
az ad app update \
  --id "${CLIENT_ID}" \
  --web-redirect-uris \
    "${CONSOLE_URL%/}/auth/callback" \
    "https://${CONSOLE_HOST}/auth/callback" \
    "http://localhost:8000"
az ad app show --id "${CLIENT_ID}" --query web.redirectUris --output json
```

The output should list all three URIs. If you added other redirect URIs to this application after the quickstart, include them in the `--web-redirect-uris` list.

## Configure the custom console hostname

1. Store the certificate and key in a TLS secret in the `openshift-config` namespace

    ```bash
    oc create secret tls console-custom-tls \
      --namespace openshift-config \
      --cert="${TLS_CERT}" \
      --key="${TLS_KEY}"
    ```

1. Set the custom hostname and serving certificate on the console Operator

    ```bash
    oc patch console.operator.openshift.io cluster --type=merge \
      -p "{\"spec\":{\"route\":{\"hostname\":\"${CONSOLE_HOST}\",\"secret\":{\"name\":\"console-custom-tls\"}}}}"
    ```

    The console Operator creates a route named `console-custom` for the hostname and changes the console's base address to `https://${CONSOLE_HOST}`. The base address determines the callback URL that the console sends to Entra ID during sign-in.

1. Wait for the console configuration to use the custom hostname, then for the console pods to restart

    The loop checks every 5 seconds for up to 5 minutes:

    ```bash
    for i in $(seq 1 60); do
      oc -n openshift-console get configmap console-config \
        -o jsonpath='{.data.console-config\.yaml}' | grep -q "consoleBaseAddress: https://${CONSOLE_HOST}" && break
      sleep 5
    done
    oc -n openshift-console get configmap console-config \
      -o jsonpath='{.data.console-config\.yaml}' | grep consoleBaseAddress
    oc -n openshift-console rollout status deployment/console --timeout=10m
    ```

    The `consoleBaseAddress` line must show `https://${CONSOLE_HOST}`. If it still shows the default hostname, check the console Operator status with `oc get clusteroperator console -o yaml` before continuing.

1. Confirm the route

    ```bash
    oc -n openshift-console get route console-custom
    ```

    The `HOST/PORT` column shows the value of `CONSOLE_HOST`.

{{% alert state="info" %}}
Do not create your own route for the console hostname instead of setting `spec.route`. The console page loads through such a route, but sign-in fails with "There was an error parsing your state cookie" because Entra ID returns the browser to the default console hostname, which does not have the sign-in cookie.
{{% /alert %}}

## Configure the custom downloads hostname

The console Operator's `spec.route` field covers only the console.

1. Create a route for the downloads service that uses the same certificate

    ```bash
    oc -n openshift-console create route edge downloads-custom-domain \
      --service=downloads \
      --port=http \
      --hostname="${DOWNLOADS_HOST}" \
      --cert="${TLS_CERT}" \
      --key="${TLS_KEY}" \
      --insecure-policy=Redirect
    ```

    Do not name this route `downloads-custom` or `console-custom`. The console Operator manages routes with those names and deletes them when they are not configured through the Operator.

1. Point the console's CLI download links to the custom hostname

    ```bash
    oc patch console.operator.openshift.io cluster --type=merge \
      -p "{\"spec\":{\"ingress\":{\"clientDownloadsURL\":\"https://${DOWNLOADS_HOST}\"}}}"
    ```

1. Confirm that the CLI download links use the custom hostname

    The console Operator updates the links within a minute:

    ```bash
    oc get consoleclidownloads oc-cli-downloads \
      -o jsonpath='{range .spec.links[*]}{.href}{"\n"}{end}' | head -n 3
    ```

    The `oc` download links start with `https://${DOWNLOADS_HOST}`. If they still show the default downloads hostname, wait a minute and run the command again.

## Verify

1. Confirm that the console Operator is healthy and both routes use the custom hostnames

    ```bash
    oc get clusteroperator console
    oc -n openshift-console get route console-custom downloads-custom-domain
    ```

    The console Operator reports `AVAILABLE` as `True` and `DEGRADED` as `False`, and the `HOST/PORT` column shows `CONSOLE_HOST` and `DOWNLOADS_HOST`.

1. Confirm that both hostnames respond with a trusted certificate

    ```bash
    for host in "${CONSOLE_HOST}" "${DOWNLOADS_HOST}"; do
      curl -sS -o /dev/null -w "${host}: HTTP %{http_code}\n" "https://${host}/"
    done
    ```

    Expected output:

    ```text
    console.aro.example.com: HTTP 200
    downloads.aro.example.com: HTTP 200
    ```

    `curl` validates the certificate by default, so a certificate problem produces an error instead of a status code. If `curl` cannot resolve a hostname, your local DNS resolver might still cache an earlier lookup; wait for the TTL to expire and try again.

1. Sign in through a browser

    ```bash
    printf 'OpenShift console: https://%s\n' "${CONSOLE_HOST}"
    ```

    Open the URL in a private browser window and sign in with the Microsoft Entra user granted access in the quickstart. The console loads on the custom hostname, and the **Command Line Tools** page links to `https://${DOWNLOADS_HOST}`.

Use the custom hostname for console sign-in from now on.


## Related documentation

* [Configure an external authentication provider for ARO (HCP)](https://learn.microsoft.com/en-us/azure/openshift/howto-configure-external-authentication)
* [Manage DNS records and record sets by using the Azure CLI](https://learn.microsoft.com/en-us/azure/dns/dns-operations-recordsets-cli)
* [certbot-dns-azure plugin](https://docs.certbot-dns-azure.co.uk/en/latest/)
