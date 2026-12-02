---
date: '2026-12-01'
title: Connecting OpenShift Dedicated Workloads with Workload Identity Federation
tags: ["OSD"]
authors:
  - Kevin Collins
  - Kumudu Herath
validated_version: "4.22"
---

OpenShift Dedicated (OSD) clusters on Google Cloud that use Workload Identity Federation (WIF) authenticate their own components to Google Cloud without service account keys. Your applications can use the same trust. This guide shows how that works for application pods: which pieces OpenShift Cluster Manager (OCM) already created, which pieces you add, and what happens inside a pod when it exchanges its OpenShift identity for Google credentials.

The example workload is a small "guestbook" application that writes to a Cloud SQL for PostgreSQL database. Cloud SQL is only the example target: the WIF configuration is the same for any Google Cloud API, and only the IAM roles you grant to the Google service account change.

## How WIF works for application pods

![Architecture of an OpenShift Dedicated guestbook pod using Workload Identity Federation: the pod identity webhook injects a projected token and credential configuration, the Cloud SQL Auth Proxy exchanges the token with Google STS, impersonates the Google service account through the IAM Credentials API, and connects to Cloud SQL for PostgreSQL with IAM database authentication](OSD_WIF_Cloud_SQL_Architecture.png)

| Piece | Created by | Purpose |
|-------|-----------|---------|
| Workload identity pool and `oidc` provider | OCM, when you created the WIF configuration | Trusts tokens issued by the cluster (issuer `https://openshift.com`, audience `openshift`) and maps the token subject to a Google principal |
| Pod identity webhook | OSD, on every WIF cluster | Injects a projected token and a credential configuration file into pods whose service account is annotated |
| Annotated OpenShift service account | You | Tells the webhook which provider, audience, and Google service account to use |
| Google service account with a `roles/iam.workloadIdentityUser` binding | You | Decides which OpenShift service account may impersonate the Google service account |
| IAM roles on the Google service account | You | Decides what the workload can do in Google Cloud |

When a pod runs with the annotated service account:

1. The kubelet mounts a short-lived OpenShift token whose subject is `system:serviceaccount:<namespace>:<service-account>`.
1. A Google client library reads the injected credential configuration and sends the token to Google STS, which validates it against the cluster's provider and returns a federated token.
1. The client library calls the IAM Credentials API with the federated token to impersonate the Google service account. This call succeeds only if the `workloadIdentityUser` binding names this exact OpenShift service account.
1. The workload calls Google APIs with the resulting access token. Tokens are refreshed automatically, and no key is stored anywhere.

The pool trusts every service account in the cluster at step 2. The IAM binding at step 3 is the authorization boundary. You test both behaviors later in this guide.

## Prerequisites

* An OSD on Google Cloud cluster with the Customer Cloud Subscription (CCS) infrastructure type that uses WIF, version 4.20 or later, in the `ready` state. The example deployment uses Kubernetes native sidecar containers, which are generally available from OpenShift 4.20. This guide was validated on 4.22.
* The `oc`, `ocm`, `gcloud`, and `jq` CLIs. On macOS with Homebrew:

  ```bash
  brew install openshift-cli ocm jq
  brew install --cask google-cloud-sdk
  ```

* A Google Cloud user account (not a service account) with permissions in the cluster's project to create service accounts, change IAM policies, enable APIs, and create Cloud SQL instances, users, and Data API statements. The `roles/owner` role, or the combination of `roles/iam.serviceAccountAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/serviceusage.serviceUsageAdmin`, `roles/cloudsql.admin`, and `roles/cloudsql.instanceUser`, is sufficient. To inspect the WIF provider, you also need `roles/iam.workloadIdentityPoolViewer` (or `roles/owner`) on the project that hosts the workload identity pool: the cluster project, or the dedicated federated project if your WIF configuration uses one.
* An OpenShift user who can create projects on the cluster. This guide was validated with a member of the `cluster-admins` group.
* Outbound internet access from the cluster's worker nodes to Google APIs and to the Cloud SQL instance's public IP address on TCP port 3307. Clusters that use the VPC that OSD creates have this access. If you installed into an existing VPC with restricted egress, allow this traffic first.

{{% alert state="warning" %}}
This guide creates a billable Cloud SQL instance. Follow the cleanup section when you are done.
{{% /alert %}}

The commands in this guide use bash or zsh syntax.

### Log in to the CLIs

```bash
ocm login --use-auth-code
gcloud auth login
```

You log in with `oc` after you set the cluster name in the next section.

### Set environment variables

Set the values you choose. Replace `my-cluster` with the name of your OSD cluster and `us-east1` with the region for the Cloud SQL instance (ideally the cluster's region):

```bash
export CLUSTER_NAME="my-cluster"
export GCP_REGION="us-east1"
export NAMESPACE="cloudsql-demo"
export K8S_SA_NAME="cloudsql-app"
export GCP_SA_NAME="${CLUSTER_NAME}-sql-app"
export SQL_INSTANCE="${CLUSTER_NAME}-pg"
export DB_NAME="appdb"
```
{{% alert state="warning" %}}
GCP service-account (GCP_SA_NAME) has 30 character limit. 
{{% /alert %}}

Discover the cluster's WIF configuration from OCM:

```bash
export WIF_CONFIG_ID=$(ocm describe cluster "${CLUSTER_NAME}" --json | jq -r '.gcp.authentication.id // empty')
echo "WIF_CONFIG_ID=${WIF_CONFIG_ID:?no WIF configuration found. Check CLUSTER_NAME and confirm that the cluster uses WIF}"
```

If this command reports an error, stop: the cluster name is wrong or the cluster does not use WIF, and this guide does not apply.

Read the pool and provider details from the WIF configuration. The pool can live in a dedicated federated project; older WIF configurations report a federated project number of `0`, in which case the cluster project number applies:

```bash
export WIF_JSON=$(ocm get "/api/clusters_mgmt/v1/gcp/wif_configs/${WIF_CONFIG_ID}")
export GCP_PROJECT_ID=$(echo "${WIF_JSON}" | jq -r '.gcp.project_id // empty')
export WIF_PROJECT_NUMBER=$(echo "${WIF_JSON}" | jq -r 'if (.gcp.federated_project_number // "0") != "0" then .gcp.federated_project_number else .gcp.project_number // empty end')
export WIF_POOL_ID=$(echo "${WIF_JSON}" | jq -r '.gcp.workload_identity_pool.pool_id // empty')
export WIF_PROVIDER_ID=$(echo "${WIF_JSON}" | jq -r '.gcp.workload_identity_pool.identity_provider.identity_provider_id // empty')
export WIF_AUDIENCE=$(echo "${WIF_JSON}" | jq -r '.gcp.workload_identity_pool.identity_provider.allowed_audiences[0] // empty')
```

Discover the cluster API URL and log in with `oc`. Enter the credentials for your cluster identity provider when prompted, or add `--web` to log in through a browser:

```bash
export CLUSTER_API_URL=$(ocm describe cluster "${CLUSTER_NAME}" --json | jq -r '.api.url // empty')
oc login "${CLUSTER_API_URL}"
```

Derive the remaining values. `WIF_POOL` and `WIF_PROVIDER` are the full resource names of the pool and provider. Cloud SQL names an IAM service account database user after the service account email without the `.gserviceaccount.com` suffix:

```bash
export WIF_POOL="projects/${WIF_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WIF_POOL_ID}"
export WIF_PROVIDER="${WIF_POOL}/providers/${WIF_PROVIDER_ID}"
export GCP_SA_EMAIL="${GCP_SA_NAME}@${GCP_PROJECT_ID}.iam.gserviceaccount.com"
export DB_USER="${GCP_SA_EMAIL%.gserviceaccount.com}"
export ADMIN_ACCOUNT=$(gcloud config get-value account)
```

Check that every value is set:

```bash
for v in CLUSTER_NAME GCP_REGION NAMESPACE K8S_SA_NAME GCP_SA_NAME SQL_INSTANCE DB_NAME \
  WIF_CONFIG_ID GCP_PROJECT_ID WIF_PROJECT_NUMBER WIF_POOL_ID WIF_PROVIDER_ID WIF_AUDIENCE \
  CLUSTER_API_URL WIF_POOL WIF_PROVIDER GCP_SA_EMAIL DB_USER ADMIN_ACCOUNT; do
  val=$(printenv "${v}")
  printf '%-20s %s\n' "${v}" "${val:-MISSING}"
done
```

Do not continue if any line shows `MISSING`. `WIF_AUDIENCE` must be `openshift`.

## Inspect the trust that OCM created

Look at the provider that OCM created with your WIF configuration:

```bash
gcloud iam workload-identity-pools providers describe "${WIF_PROVIDER}" \
  --format="yaml(oidc.issuerUri,oidc.allowedAudiences,attributeMapping,attributeCondition)"
```

Expected output:

```yaml
attributeMapping:
  google.subject: assertion.sub
oidc:
  allowedAudiences:
  - openshift
  issuerUri: https://openshift.com
```

* `issuerUri` and `allowedAudiences`: STS accepts only tokens issued by the cluster for the `openshift` audience.
* `attributeMapping`: the token's `sub` claim, for example `system:serviceaccount:cloudsql-demo:cloudsql-app`, becomes the Google principal `principal://iam.googleapis.com/<pool>/subject/<sub>`. You use this principal in the IAM binding.
* No `attributeCondition`: any service account in the cluster can obtain a federated token. Access to Google resources is controlled by IAM bindings.

## Allow an OpenShift service account to impersonate a Google service account

1. Create the Google service account that the workload impersonates:

   ```bash
   gcloud iam service-accounts create "${GCP_SA_NAME}" \
     --project="${GCP_PROJECT_ID}" \
     --display-name="OSD WIF Cloud SQL app"
   ```

1. Grant `roles/iam.workloadIdentityUser` on the Google service account to the principal for one OpenShift service account. This binding is what allows the impersonation in step 3 of the flow:

   ```bash
   gcloud iam service-accounts add-iam-policy-binding "${GCP_SA_EMAIL}" \
     --project="${GCP_PROJECT_ID}" \
     --role=roles/iam.workloadIdentityUser \
     --member="principal://iam.googleapis.com/${WIF_POOL}/subject/system:serviceaccount:${NAMESPACE}:${K8S_SA_NAME}"
   ```

## Annotate the OpenShift service account

1. Create the project and service account:

   ```bash
   oc new-project "${NAMESPACE}"
   oc create serviceaccount "${K8S_SA_NAME}" -n "${NAMESPACE}"
   ```

1. Annotate the service account so that the pod identity webhook injects credentials into every pod that uses it:

   ```bash
   oc annotate serviceaccount "${K8S_SA_NAME}" -n "${NAMESPACE}" \
     cloud.google.com/workload-identity-provider="${WIF_PROVIDER}" \
     cloud.google.com/service-account-email="${GCP_SA_EMAIL}" \
     cloud.google.com/audience="${WIF_AUDIENCE}" \
     cloud.google.com/injection-mode="direct"
   ```

   | Annotation | Purpose |
   |------------|---------|
   | `workload-identity-provider` | The provider that STS validates the token against |
   | `service-account-email` | The Google service account to impersonate |
   | `audience` | The audience of the projected token; must match the provider's allowed audience |
   | `injection-mode: direct` | The webhook writes the credential configuration directly into the pod |

{{% alert state="info" %}}
The `cloud.google.com/audience` annotation is required on OSD. Without it, the webhook requests tokens for the `sts.googleapis.com` audience, which the OCM-created provider rejects because it only allows the `openshift` audience.
{{% /alert %}}

## Prepare the example target: Cloud SQL

The Google service account can now be impersonated, but it has no permissions yet. In this section you create the Cloud SQL instance and grant the Google service account access to it. With a different Google service, you would grant that service's roles instead.

1. Enable the Cloud SQL Admin API and create a PostgreSQL instance with IAM database authentication. The Data API (`--data-api-access`) lets you run SQL from `gcloud` with your own IAM identity, so no database password is needed. Creation takes several minutes:

   ```bash
   gcloud services enable sqladmin.googleapis.com --project="${GCP_PROJECT_ID}"
   gcloud sql instances create "${SQL_INSTANCE}" \
     --project="${GCP_PROJECT_ID}" \
     --region="${GCP_REGION}" \
     --database-version=POSTGRES_16 \
     --edition=ENTERPRISE \
     --tier=db-g1-small \
     --database-flags=cloudsql.iam_authentication=on \
     --data-api-access=ALLOW_DATA_API
   ```

   The instance gets a public IP address with no authorized networks. The Cloud SQL Auth Proxy connects over an encrypted, IAM-authorized channel. For production, consider [private IP](https://cloud.google.com/sql/docs/postgres/configure-private-ip).

1. Capture the instance connection name:

   ```bash
   export SQL_CONNECTION_NAME=$(gcloud sql instances describe "${SQL_INSTANCE}" \
     --project="${GCP_PROJECT_ID}" --format='value(connectionName)')
   echo "SQL_CONNECTION_NAME=${SQL_CONNECTION_NAME:?not found. Check SQL_INSTANCE and that the instance was created}"
   ```

   The output has the form `<project-id>:<region>:<instance>`. If the command reports an error, stop and check the instance creation output.

1. Grant the Google service account permission to connect to Cloud SQL and to sign in with IAM database authentication:

   ```bash
   gcloud projects add-iam-policy-binding "${GCP_PROJECT_ID}" \
     --member="serviceAccount:${GCP_SA_EMAIL}" \
     --role=roles/cloudsql.client --condition=None
   gcloud projects add-iam-policy-binding "${GCP_PROJECT_ID}" \
     --member="serviceAccount:${GCP_SA_EMAIL}" \
     --role=roles/cloudsql.instanceUser --condition=None
   ```

1. Create the database, add your own account as a database administrator, and add the Google service account as a database user:

   ```bash
   gcloud sql databases create "${DB_NAME}" \
     --instance="${SQL_INSTANCE}" --project="${GCP_PROJECT_ID}"
   gcloud sql users create "${ADMIN_ACCOUNT}" \
     --instance="${SQL_INSTANCE}" --project="${GCP_PROJECT_ID}" \
     --type=cloud_iam_user --database-roles=cloudsqlsuperuser
   gcloud sql users create "${DB_USER}" \
     --instance="${SQL_INSTANCE}" --project="${GCP_PROJECT_ID}" \
     --type=cloud_iam_service_account
   ```

1. Create the `guestbook` table and grant the application only `SELECT` and `INSERT`. The `db_user` column records the database identity that wrote each row:

   ```bash
   gcloud sql instances execute-sql "${SQL_INSTANCE}" \
     --project="${GCP_PROJECT_ID}" --database="${DB_NAME}" \
     --sql="CREATE TABLE guestbook (
       id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       pod       text        NOT NULL,
       db_user   text        NOT NULL DEFAULT current_user,
       signed_at timestamptz NOT NULL DEFAULT now()
     );
     GRANT SELECT, INSERT ON guestbook TO \"${DB_USER}\";"
   ```

   The output ends with `message: Execution complete. 1 result set(s) returned.`

## Deploy the workload

Each pod runs two containers. Both use the `${K8S_SA_NAME}` service account, so the webhook injects credentials into both:

* `cloud-sql-proxy`: the [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy), a Google client that uses the injected credentials automatically. It listens on `127.0.0.1:5432` and, with `--auto-iam-authn`, signs in to PostgreSQL as the Google service account.
* `app`: the Red Hat PostgreSQL 16 image, used for its `psql` client. Every 30 seconds it signs the guestbook and prints the five most recent entries. It has no password or key.

1. Create the deployment manifest. The unquoted heredoc substitutes your environment variables into the file; `\${POD_NAME}` is escaped so that the container resolves it at runtime:

   ```bash
   cat <<EOF > guestbook-deployment.yaml
   apiVersion: apps/v1
   kind: Deployment
   metadata:
     name: guestbook
     namespace: ${NAMESPACE}
   spec:
     replicas: 2
     selector:
       matchLabels:
         app: guestbook
     template:
       metadata:
         labels:
           app: guestbook
       spec:
         serviceAccountName: ${K8S_SA_NAME}
         initContainers:
         - name: cloud-sql-proxy
           image: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2.28.1
           restartPolicy: Always
           args:
           - --auto-iam-authn
           - --structured-logs
           - --enable-builtin-metrics=false
           - --port=5432
           - --health-check
           - --http-address=0.0.0.0
           - ${SQL_CONNECTION_NAME}
           startupProbe:
             httpGet:
               path: /startup
               port: 9090
             periodSeconds: 2
             failureThreshold: 30
           securityContext:
             allowPrivilegeEscalation: false
             capabilities:
               drop: ["ALL"]
           resources:
             requests:
               cpu: 50m
               memory: 64Mi
         containers:
         - name: app
           image: registry.redhat.io/rhel9/postgresql-16:latest
           env:
           - name: PGHOST
             value: "127.0.0.1"
           - name: PGPORT
             value: "5432"
           - name: PGDATABASE
             value: "${DB_NAME}"
           - name: PGUSER
             value: "${DB_USER}"
           - name: POD_NAME
             valueFrom:
               fieldRef:
                 fieldPath: metadata.name
           command: ["/bin/bash", "-c"]
           args:
           - |
             while true; do
               psql -v ON_ERROR_STOP=1 -q -c "INSERT INTO guestbook (pod) VALUES ('\${POD_NAME}');" \
                 -c "SELECT id, pod, db_user, signed_at FROM guestbook ORDER BY id DESC LIMIT 5;" || exit 1
               sleep 30
             done
           securityContext:
             allowPrivilegeEscalation: false
             capabilities:
               drop: ["ALL"]
           resources:
             requests:
               cpu: 50m
               memory: 64Mi
   EOF
   ```

1. Apply the manifest and wait for the rollout:

   ```bash
   oc apply -f guestbook-deployment.yaml
   oc rollout status deployment/guestbook -n "${NAMESPACE}" --timeout=5m
   ```

   If IAM bindings are still propagating, the `app` container can exit and restart once or twice before it succeeds.

## Follow the identity through the pod

These checks walk through the flow from the overview, using the running pods.

1. **What the webhook injected.** Confirm that the pod has the credential configuration environment variable:

   ```bash
   oc get pods -n "${NAMESPACE}" -l app=guestbook -o json \
     | jq -r '.items[0].spec.containers[0].env[] | select(.name=="GOOGLE_APPLICATION_CREDENTIALS")'
   ```

   Expected output:

   ```json
   {
     "name": "GOOGLE_APPLICATION_CREDENTIALS",
     "value": "/var/run/secrets/workload-identity/federation.json"
   }
   ```

   View the credential configuration. It contains no secret, only instructions for the client library: which token file to read, which provider to present it to, and which Google service account to impersonate:

   ```bash
   oc exec -n "${NAMESPACE}" deployment/guestbook -c app -- \
     cat /var/run/secrets/workload-identity/federation.json | jq .
   ```

   Expected output (abbreviated):

   ```json
   {
     "type": "external_account",
     "audience": "//iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/oidc",
     "token_url": "https://sts.googleapis.com/v1/token",
     "service_account_impersonation_url": "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/osd-cloudsql-app@<project-id>.iam.gserviceaccount.com:generateAccessToken",
     "credential_source": {
       "file": "/var/run/secrets/sts.googleapis.com/serviceaccount/token"
     }
   }
   ```

1. **The OpenShift token.** Decode the claims of the projected token. They match the provider's issuer and audience, and the subject is the value in your IAM binding:

   ```bash
   oc exec -n "${NAMESPACE}" deployment/guestbook -c app -- python3 -c "
   import base64, json
   p = open('/var/run/secrets/sts.googleapis.com/serviceaccount/token').read().split('.')[1]
   c = json.loads(base64.urlsafe_b64decode(p + '=' * (-len(p) % 4)))
   print(json.dumps({k: c[k] for k in ('iss', 'aud', 'sub')}, indent=2))"
   ```

   Expected output:

   ```json
   {
     "iss": "https://openshift.com",
     "aud": [
       "openshift"
     ],
     "sub": "system:serviceaccount:cloudsql-demo:cloudsql-app"
   }
   ```

1. **The exchange, step by step.** Client libraries perform this exchange automatically. To see it, run the two calls yourself from inside the pod by using `curl`. The commands read their inputs from the injected credential configuration and print only token metadata, never the tokens:

   ```bash
   oc exec -n "${NAMESPACE}" deployment/guestbook -c app -- bash -c '
   CRED=/var/run/secrets/workload-identity/federation.json
   AUDIENCE=$(python3 -c "import json; print(json.load(open(\"${CRED}\"))[\"audience\"])")
   IMPERSONATION_URL=$(python3 -c "import json; print(json.load(open(\"${CRED}\"))[\"service_account_impersonation_url\"])")
   SUBJECT_TOKEN=$(cat /var/run/secrets/sts.googleapis.com/serviceaccount/token)

   echo "Step 2: exchange the OpenShift token with Google STS"
   STS=$(curl -s https://sts.googleapis.com/v1/token \
     --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
     --data-urlencode audience="${AUDIENCE}" \
     --data-urlencode subject_token_type=urn:ietf:params:oauth:token-type:jwt \
     --data-urlencode requested_token_type=urn:ietf:params:oauth:token-type:access_token \
     --data-urlencode scope=https://www.googleapis.com/auth/cloud-platform \
     --data-urlencode subject_token="${SUBJECT_TOKEN}")
   echo "${STS}" | python3 -c "import json,sys; d=json.load(sys.stdin); print({k: v for k, v in d.items() if k != \"access_token\"})"
   FEDERATED_TOKEN=$(echo "${STS}" | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"access_token\", \"\"))")

   echo "Step 3: impersonate the Google service account"
   curl -s -X POST "${IMPERSONATION_URL}" \
     -H "Authorization: Bearer ${FEDERATED_TOKEN}" \
     -H "Content-Type: application/json" \
     -d "{\"scope\": [\"https://www.googleapis.com/auth/cloud-platform\"]}" \
     | python3 -c "import json,sys; d=json.load(sys.stdin); print({k: v for k, v in d.items() if k != \"accessToken\"})"
   '
   ```

   Expected output:

   ```text
   Step 2: exchange the OpenShift token with Google STS
   {'issued_token_type': 'urn:ietf:params:oauth:token-type:access_token', 'token_type': 'Bearer', 'expires_in': 3599}
   Step 3: impersonate the Google service account
   {'expireTime': '2026-12-01T21:36:59Z'}
   ```

1. **The result in the target service.** View the application output. The `db_user` column shows that PostgreSQL authenticated each pod as the Google service account:

   ```bash
   oc logs deployment/guestbook -n "${NAMESPACE}" -c app --tail=9
   ```

   Example output:

   ```text
    id |            pod             |              db_user               |           signed_at
   ----+----------------------------+------------------------------------+-------------------------------
     5 | guestbook-5b49c66df6-6lslg | osd-cloudsql-app@my-project.iam    | 2026-12-01 19:49:52.280905+00
     4 | guestbook-5b49c66df6-qn7q5 | osd-cloudsql-app@my-project.iam    | 2026-12-01 19:49:35.932836+00
     3 | guestbook-5b49c66df6-6lslg | osd-cloudsql-app@my-project.iam    | 2026-12-01 19:49:22.20313+00
     2 | guestbook-5b49c66df6-qn7q5 | osd-cloudsql-app@my-project.iam    | 2026-12-01 19:49:05.858138+00
     1 | guestbook-5b49c66df6-6lslg | osd-cloudsql-app@my-project.iam    | 2026-12-01 19:48:52.136951+00
   (5 rows)
   ```

   Confirm the same from the database side:

   ```bash
   gcloud sql instances execute-sql "${SQL_INSTANCE}" \
     --project="${GCP_PROJECT_ID}" --database="${DB_NAME}" \
     --sql="SELECT pod, db_user, count(*) AS signatures FROM guestbook GROUP BY pod, db_user ORDER BY pod;"
   ```

   The result contains one row per pod, each with `db_user` set to the value of `${DB_USER}`.

## Confirm that the IAM binding is the authorization boundary

Create a second service account in the same namespace with the same annotations but no `workloadIdentityUser` binding, and repeat the exchange from a pod that uses it.

1. Create and annotate the service account, and start a test pod:

   ```bash
   oc create serviceaccount unbound -n "${NAMESPACE}"
   oc annotate serviceaccount unbound -n "${NAMESPACE}" \
     cloud.google.com/workload-identity-provider="${WIF_PROVIDER}" \
     cloud.google.com/service-account-email="${GCP_SA_EMAIL}" \
     cloud.google.com/audience="${WIF_AUDIENCE}" \
     cloud.google.com/injection-mode="direct"
   oc apply -f - <<EOF
   apiVersion: v1
   kind: Pod
   metadata:
     name: wif-unbound
     namespace: ${NAMESPACE}
   spec:
     serviceAccountName: unbound
     containers:
     - name: test
       image: registry.redhat.io/rhel9/postgresql-16:latest
       command: ["sleep", "infinity"]
       securityContext:
         allowPrivilegeEscalation: false
         runAsNonRoot: true
         seccompProfile:
           type: RuntimeDefault
         capabilities:
           drop: ["ALL"]
   EOF
   oc wait pod/wif-unbound -n "${NAMESPACE}" --for=condition=Ready --timeout=2m
   ```

1. Run the same exchange in the test pod:

   ```bash
   oc exec -n "${NAMESPACE}" wif-unbound -- bash -c '
   CRED=/var/run/secrets/workload-identity/federation.json
   AUDIENCE=$(python3 -c "import json; print(json.load(open(\"${CRED}\"))[\"audience\"])")
   IMPERSONATION_URL=$(python3 -c "import json; print(json.load(open(\"${CRED}\"))[\"service_account_impersonation_url\"])")
   SUBJECT_TOKEN=$(cat /var/run/secrets/sts.googleapis.com/serviceaccount/token)

   echo "Step 2: exchange the OpenShift token with Google STS"
   STS=$(curl -s https://sts.googleapis.com/v1/token \
     --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
     --data-urlencode audience="${AUDIENCE}" \
     --data-urlencode subject_token_type=urn:ietf:params:oauth:token-type:jwt \
     --data-urlencode requested_token_type=urn:ietf:params:oauth:token-type:access_token \
     --data-urlencode scope=https://www.googleapis.com/auth/cloud-platform \
     --data-urlencode subject_token="${SUBJECT_TOKEN}")
   echo "${STS}" | python3 -c "import json,sys; d=json.load(sys.stdin); print({k: v for k, v in d.items() if k != \"access_token\"})"
   FEDERATED_TOKEN=$(echo "${STS}" | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"access_token\", \"\"))")

   echo "Step 3: impersonate the Google service account"
   curl -s -X POST "${IMPERSONATION_URL}" \
     -H "Authorization: Bearer ${FEDERATED_TOKEN}" \
     -H "Content-Type: application/json" \
     -d "{\"scope\": [\"https://www.googleapis.com/auth/cloud-platform\"]}" \
     | python3 -c "import json,sys; e=json.load(sys.stdin).get(\"error\", {}); print(e.get(\"status\"), [d.get(\"metadata\", {}).get(\"permission\") for d in e.get(\"details\", [])])"
   '
   ```

   Expected output:

   ```text
   Step 2: exchange the OpenShift token with Google STS
   {'issued_token_type': 'urn:ietf:params:oauth:token-type:access_token', 'token_type': 'Bearer', 'expires_in': 3599}
   Step 3: impersonate the Google service account
   PERMISSION_DENIED ['iam.serviceAccounts.getAccessToken']
   ```

   STS accepts the token because the pool trusts every service account in the cluster. Impersonation is denied because the Google service account's IAM policy names only `system:serviceaccount:${NAMESPACE}:${K8S_SA_NAME}`.

1. Remove the test pod and service account:

   ```bash
   oc delete pod wif-unbound -n "${NAMESPACE}"
   oc delete serviceaccount unbound -n "${NAMESPACE}"
   ```

## Cleanup

Delete the OpenShift project:

```bash
oc delete project "${NAMESPACE}"
```

Delete the Cloud SQL instance. This permanently deletes the instance and its data:

```bash
gcloud sql instances delete "${SQL_INSTANCE}" --project="${GCP_PROJECT_ID}" --quiet
```

Remove the project IAM bindings, then delete the Google service account. Deleting the service account also removes its `workloadIdentityUser` binding:

```bash
gcloud projects remove-iam-policy-binding "${GCP_PROJECT_ID}" \
  --member="serviceAccount:${GCP_SA_EMAIL}" \
  --role=roles/cloudsql.client --condition=None
gcloud projects remove-iam-policy-binding "${GCP_PROJECT_ID}" \
  --member="serviceAccount:${GCP_SA_EMAIL}" \
  --role=roles/cloudsql.instanceUser --condition=None
gcloud iam service-accounts delete "${GCP_SA_EMAIL}" --project="${GCP_PROJECT_ID}" --quiet
```

Remove the local manifest:

```bash
rm -f guestbook-deployment.yaml
```

## Additional resources

* [Authenticating pods with short-term credentials (OpenShift Container Platform 4.22)](https://docs.redhat.com/en/documentation/openshift_container_platform/4.22/html/nodes/working-with-pods#nodes-pods-short-term-auth-configuring-gcp_nodes-pods-short-term-auth)
* [Creating a cluster on Google Cloud with Workload Identity Federation authentication](https://docs.redhat.com/en/documentation/openshift_dedicated/4/html/openshift_dedicated_clusters_on_google_cloud/osd-creating-a-cluster-on-gcp-with-workload-identity-federation)
* [Workload Identity Federation (Google Cloud)](https://cloud.google.com/iam/docs/workload-identity-federation)
* [Cloud SQL IAM database authentication](https://cloud.google.com/sql/docs/postgres/iam-authentication)
* [Cross-cloud workload identity: connecting OpenShift Dedicated to Azure services](/experts/osd/cross-cloud-wif/)
