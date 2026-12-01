---
date: '2026-11-25'
title: Forwarding ROSA HCP Control Plane Audit Logs to Microsoft Sentinel
tags: ["ROSA HCP", "Observability"]
authors:
  - Charlotte Fung
  - David Coronel
validated_version: "4.22"
---

## Overview

ROSA HCP provides a control plane log forwarder that is a separate system outside your cluster. You can use the control plane log forwarder to send your logs to either an Amazon CloudWatch log group or an Amazon S3 bucket.

This guide walks through one way to get those logs into Microsoft Sentinel, a cloud-native Security Information and Event Management (SIEM) solution. There is no native way to ship control plane logs directly to Sentinel, so you configure the ROSA control plane log forwarder to write to S3, then use an AWS Lambda function (triggered by an SQS queue fed by S3 event notifications) to reshape the audit events and push them into a Microsoft Sentinel custom table through the Azure Monitor Logs Ingestion API.

This guide differs from [Forwarding and Monitoring ROSA HCP Control Plane Audit Logs with Filebeat](/experts/rosa/audit-logs-filebeat/) by swapping Filebeat for a serverless Lambda function and a Sentinel destination.

> **Architecture diagram needs to be created:** Show the ROSA HCP control plane log forwarder writing to the S3 bucket, the S3 event notification feeding the SQS queue, the Lambda function reading the queue and the S3 objects, and the Lambda function sending records through the Data Collection Endpoint and Data Collection Rule to the custom table in the Sentinel-enabled Log Analytics workspace, with the Microsoft Entra ID app registration used for authentication.

## Prerequisites

* A ROSA HCP cluster. This guide was validated on ROSA 4.22.
* [ROSA CLI](https://console.redhat.com/openshift/downloads) v1.2.64 or later, logged in (`rosa login`).
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) configured with permissions to create, configure, and delete S3 buckets (including bucket policies and notifications), SQS queues, Lambda functions and event source mappings, CloudWatch log groups, and IAM roles and role policies, including `iam:PassRole` for the Lambda execution role.
* [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/install-azure-cli) 2.61.0 or later, logged in (`az login`) with permissions to register resource providers and to create and delete a resource group, a Log Analytics workspace, Microsoft Sentinel, Data Collection Endpoints and Rules, and role assignments.
* Microsoft Entra ID permissions to register an application.
* `jq` and `zip`.
* A Bash shell. Run all commands in the same shell session so the environment variables stay set.

Install the Azure CLI extensions used in this guide:

```bash
az extension add --name monitor-control-service --upgrade
az extension add --name log-analytics --upgrade
```

{{% alert state="info" %}}
Many enterprise tenants disable self-service app registration for regular users. If you see "You don't have permission to register applications in this directory" when you reach [Register an application for the Lambda function](#register-an-application-for-the-lambda-function), ask your Entra ID admin to either grant you the **Application Developer** role, enable self-service app registration tenant-wide, or create the app registration for you and share the client ID, tenant ID, and a client secret.
{{% /alert %}}

## Set environment variables

Set the values you choose once. The remaining values in this guide are captured automatically as resources are created.

```bash
# AWS and ROSA
export CLUSTER_NAME="my-hcp-cluster"
export CLUSTER_REGION="$(rosa describe cluster -c "${CLUSTER_NAME}" -o json | jq -r '.region.id // empty')"
test -n "${CLUSTER_REGION}" && echo "${CLUSTER_REGION}" || echo "ERROR: cluster ${CLUSTER_NAME} not found" >&2
export BUCKET_NAME="${CLUSTER_NAME}-audit-logs"           # must be globally unique
export LOG_PREFIX="${CLUSTER_NAME}"
export SQS_QUEUE_NAME="${CLUSTER_NAME}-audit-s3-events"
export LAMBDA_ROLE_NAME="${CLUSTER_NAME}-sentinel-lambda-role"
export LAMBDA_FUNCTION_NAME="${CLUSTER_NAME}-sentinel-lambda"
export AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

# Azure
export SUBSCRIPTION_ID="$(az account show --query id --output tsv)"   # replace to use a different subscription
export RESOURCE_GROUP="${CLUSTER_NAME}-sentinel-rg"       # must be a new resource group; cleanup deletes it
export LOCATION="canadacentral"                           # Azure region for the workspace
export WORKSPACE_NAME="${CLUSTER_NAME}-sentinel"
export DCE_NAME="${CLUSTER_NAME}-dce"
export DCR_NAME="${CLUSTER_NAME}-dcr"
export APP_NAME="${CLUSTER_NAME}-sentinel-ingest"
export TABLE_NAME="ROSAControlPlaneAudit_CL"            # keep this name; the queries in this guide use it
export STREAM_NAME="Custom-ROSAControlPlaneAudit"
```

## Forward control plane logs to S3

{{% alert state="info" %}}
For an S3 bucket that uses the default SSE-S3 encryption, as in this guide, the log forwarder does not need an IAM role; the bucket policy created below grants the required access. See [Forwarding control plane logs](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/logging/rosa-forwarding-control-plane-logs) for other destinations and encryption options.
{{% /alert %}}

1. Create the S3 bucket.

    ```bash
    aws s3 mb "s3://${BUCKET_NAME}" --region "${CLUSTER_REGION}"
    ```

    {{% alert state="warning" %}}
The S3 bucket **must be in the same AWS region as the ROSA HCP cluster**. ROSA validates bucket accessibility from the cluster's region. A bucket in a different region fails the pre-flight check with `Failed to reach bucket`, even if the bucket exists and the policy is correct.
{{% /alert %}}

1. Create a bucket policy that allows the ROSA central log distribution role to write to the bucket, and attach it.

    ```bash
    cat > s3-bucket-policy.json << EOF
    {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AllowCentralLogDistributionWrite",
                "Effect": "Allow",
                "Principal": {
                    "AWS": "arn:aws:iam::859037107838:role/ROSA-CentralLogDistributionRole-241c1a86"
                },
                "Action": "s3:PutObject",
                "Resource": "arn:aws:s3:::${BUCKET_NAME}/*",
                "Condition": {
                    "StringEquals": {
                        "s3:x-amz-acl": "bucket-owner-full-control"
                    }
                }
            }
        ]
    }
    EOF

    aws s3api put-bucket-policy \
      --bucket "${BUCKET_NAME}" \
      --policy file://s3-bucket-policy.json
    ```

1. Create the log forwarder configuration and the log forwarder.

    ```bash
    cat > log-fwd-config.yaml << EOF
    s3:
      s3_config_bucket_name: "${BUCKET_NAME}"
      s3_config_bucket_prefix: "${LOG_PREFIX}"
      groups:
        - "api"
        - "authentication"
    EOF

    rosa create log-forwarder -c "${CLUSTER_NAME}" --log-fwd-config="log-fwd-config.yaml"
    ```

    {{% alert state="info" %}}
This example only specifies log groups. You can also specify one or more applications in addition to the log groups. See [Log groups](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/logging/rosa-forwarding-control-plane-logs#:~:text=Table%C2%A02.1.%C2%A0Log%20groups) for the log group types and related applications.
{{% /alert %}}

1. Capture the log forwarder ID and confirm that its status is `ready`.

    ```bash
    export LOG_FORWARDER_ID="$(rosa list log-forwarder -c "${CLUSTER_NAME}" -o json \
      | jq -r --arg b "${BUCKET_NAME}" '[.[] | select(.s3.bucket_name == $b)] | if length == 1 then .[0].id else empty end')"
    test -n "${LOG_FORWARDER_ID}" || echo "ERROR: expected exactly one S3 log forwarder for ${BUCKET_NAME}" >&2

    rosa list log-forwarder -c "${CLUSTER_NAME}"
    ```

    Expected output:

    ```text
    ID                                TYPE  STATUS
    2ue7vu6ofm8clq7t85jgf7u6n8l8e05k  S3    ready
    ```

1. Verify that logs are arriving in S3. The first objects usually appear within a few minutes.

    ```bash
    aws s3 ls "s3://${BUCKET_NAME}/${LOG_PREFIX}/" \
      --region "${CLUSTER_REGION}" \
      --recursive | head -5
    ```

    Expected output (objects are grouped by cluster namespace, application, and pod):

    ```text
    2026-12-01 08:39:11       4513 my-hcp-cluster/ocm-production-<cluster-id>-my-hcp-cluster/kube-apiserver/kube-apiserver-7776c9648c-tpffz/20261201-133908-50b66e6b-beb8-4ab3-ac64-dad08d8f9f63.json.gz
    2026-12-01 08:39:20       2215 my-hcp-cluster/ocm-production-<cluster-id>-my-hcp-cluster/openshift-apiserver/openshift-apiserver-6f6997fbf9-jvh7g/20261201-133918-3a06de9e-bada-4244-ab02-722068c49749.json.gz
    2026-12-01 08:39:19       3947 my-hcp-cluster/ocm-production-<cluster-id>-my-hcp-cluster/packageserver/packageserver-757944fb69-f5lvx/20261201-133917-74b93e2d-4609-4194-91be-e8e384e6099d.json.gz
    ```

See [S3 Log Format](/experts/rosa/audit-logs-filebeat/#s3-log-format) for the format produced by the ROSA log forwarder.

## Configure the Sentinel workspace, custom table, and Data Collection Rule

{{% alert state="warning" %}}
Log Analytics and Microsoft Sentinel bill per GB of data ingested, and Kubernetes API server audit logs are high volume. Review [Microsoft Sentinel pricing](https://azure.microsoft.com/en-us/pricing/details/microsoft-sentinel/) before forwarding production clusters.
{{% /alert %}}

1. Select the subscription, register the resource providers used in this guide, and create the resource group.

    ```bash
    az account set --subscription "${SUBSCRIPTION_ID}"
    az provider register --namespace Microsoft.OperationalInsights --wait
    az provider register --namespace Microsoft.Insights --wait
    az provider register --namespace Microsoft.SecurityInsights --wait
    az group create --name "${RESOURCE_GROUP}" --location "${LOCATION}"
    ```

1. Create the Log Analytics workspace, capture its resource ID, and enable Microsoft Sentinel on it.

    ```bash
    export WORKSPACE_RESOURCE_ID="$(az monitor log-analytics workspace create \
      --resource-group "${RESOURCE_GROUP}" --workspace-name "${WORKSPACE_NAME}" \
      --location "${LOCATION}" --sku PerGB2018 --query id --output tsv)"
    echo "${WORKSPACE_RESOURCE_ID}"

    az rest --method put \
      --url "https://management.azure.com${WORKSPACE_RESOURCE_ID}/providers/Microsoft.SecurityInsights/onboardingStates/default?api-version=2024-03-01" \
      --body '{"properties":{"customerManagedKey": false}}'
    ```

1. Create the Data Collection Endpoint (DCE) and capture its resource ID and logs ingestion endpoint.

    ```bash
    az monitor data-collection endpoint create \
      --resource-group "${RESOURCE_GROUP}" --location "${LOCATION}" \
      --name "${DCE_NAME}" --public-network-access Enabled --output none

    export DCE_INGESTION_ENDPOINT_ID="$(az monitor data-collection endpoint show \
      --resource-group "${RESOURCE_GROUP}" --name "${DCE_NAME}" --query id --output tsv)"
    export DCE_INGESTION_ENDPOINT="$(az monitor data-collection endpoint show \
      --resource-group "${RESOURCE_GROUP}" --name "${DCE_NAME}" --query logsIngestion.endpoint --output tsv)"
    echo "${DCE_INGESTION_ENDPOINT}"
    ```

1. Create the custom table.

    ```bash
    az monitor log-analytics workspace table create \
      --resource-group "${RESOURCE_GROUP}" --workspace-name "${WORKSPACE_NAME}" \
      --name "${TABLE_NAME}" \
      --columns TimeGenerated=datetime AuditID=string Stage=string Verb=string RequestURI=string \
                UserName=string UserGroups=dynamic SourceIPs=dynamic UserAgent=string ResponseCode=int \
                ObjectRef=dynamic AuthorizationDecision=string AuthorizationReason=string \
                SourceApplication=string ClusterId=string RequestReceivedTime=datetime \
                StageTime=datetime RawEvent=dynamic

    # A new table can take up to a minute before a DCR can reference it
    sleep 60
    ```

1. Create the Data Collection Rule (DCR). The DCR declares the incoming stream schema and maps it to the custom table's output stream.

    ```bash
    cat > dcr.json << EOF
    {
      "location": "${LOCATION}",
      "properties": {
        "dataCollectionEndpointId": "${DCE_INGESTION_ENDPOINT_ID}",
        "streamDeclarations": {
          "${STREAM_NAME}": {
            "columns": [
              { "name": "TimeGenerated", "type": "datetime" },
              { "name": "AuditID", "type": "string" },
              { "name": "Stage", "type": "string" },
              { "name": "Verb", "type": "string" },
              { "name": "RequestURI", "type": "string" },
              { "name": "UserName", "type": "string" },
              { "name": "UserGroups", "type": "dynamic" },
              { "name": "SourceIPs", "type": "dynamic" },
              { "name": "UserAgent", "type": "string" },
              { "name": "ResponseCode", "type": "int" },
              { "name": "ObjectRef", "type": "dynamic" },
              { "name": "AuthorizationDecision", "type": "string" },
              { "name": "AuthorizationReason", "type": "string" },
              { "name": "SourceApplication", "type": "string" },
              { "name": "ClusterId", "type": "string" },
              { "name": "RequestReceivedTime", "type": "datetime" },
              { "name": "StageTime", "type": "datetime" },
              { "name": "RawEvent", "type": "dynamic" }
            ]
          }
        },
        "destinations": {
          "logAnalytics": [{ "workspaceResourceId": "${WORKSPACE_RESOURCE_ID}", "name": "rosaSentinelWorkspace" }]
        },
        "dataFlows": [{
          "streams": ["${STREAM_NAME}"],
          "destinations": ["rosaSentinelWorkspace"],
          "outputStream": "Custom-${TABLE_NAME}"
        }]
      }
    }
    EOF

    az rest --method put \
      --url "https://management.azure.com/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${RESOURCE_GROUP}/providers/Microsoft.Insights/dataCollectionRules/${DCR_NAME}?api-version=2023-03-11" \
      --body @dcr.json --output none

    export DCR_RESOURCE_ID="$(az monitor data-collection rule show \
      --resource-group "${RESOURCE_GROUP}" --name "${DCR_NAME}" --query id --output tsv)"
    export DCR_IMMUTABLE_ID="$(az monitor data-collection rule show \
      --resource-group "${RESOURCE_GROUP}" --name "${DCR_NAME}" --query immutableId --output tsv)"
    echo "${DCR_IMMUTABLE_ID}"
    ```

    If the `az rest` command fails with `InvalidOutputTable`, the custom table is not available yet. Wait a minute and run this step again.

### Register an application for the Lambda function

The Lambda function authenticates to the Logs Ingestion API as a Microsoft Entra ID application.

1. Create the app registration and its service principal, and capture the IDs and a client secret.

    ```bash
    export APP_ID="$(az ad app create --display-name "${APP_NAME}" \
      --sign-in-audience AzureADMyOrg --query appId --output tsv)"
    export APP_SP_OBJECT_ID="$(az ad sp create --id "${APP_ID}" --query id --output tsv)"
    export TENANT_ID="$(az account show --query tenantId --output tsv)"
    export CLIENT_SECRET="$(az ad app credential reset --id "${APP_ID}" \
      --display-name lambda --query password --output tsv)"
    echo "${APP_ID}"
    ```

    If your Entra ID admin created the app registration for you, set `APP_ID`, `TENANT_ID`, and `CLIENT_SECRET` to the values they provided, and set `APP_SP_OBJECT_ID` with `az ad sp show --id "${APP_ID}" --query id --output tsv`.

1. Allow the application to send data through the DCR.

    ```bash
    az role assignment create \
      --assignee-object-id "${APP_SP_OBJECT_ID}" \
      --assignee-principal-type ServicePrincipal \
      --role "Monitoring Metrics Publisher" \
      --scope "${DCR_RESOURCE_ID}"
    ```

## Create the SQS queue and Lambda function

1. Create an SQS queue and allow the S3 bucket to send messages to it.

    ```bash
    export SQS_QUEUE_URL="$(aws sqs create-queue --queue-name "${SQS_QUEUE_NAME}" \
      --region "${CLUSTER_REGION}" --query QueueUrl --output text)"
    export SQS_QUEUE_ARN="$(aws sqs get-queue-attributes --queue-url "${SQS_QUEUE_URL}" \
      --region "${CLUSTER_REGION}" --attribute-names QueueArn --query Attributes.QueueArn --output text)"

    cat > sqs-attrs.json << EOF
    {
      "Policy": "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"AllowS3SendMessage\",\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"s3.amazonaws.com\"},\"Action\":\"SQS:SendMessage\",\"Resource\":\"${SQS_QUEUE_ARN}\",\"Condition\":{\"ArnEquals\":{\"aws:SourceArn\":\"arn:aws:s3:::${BUCKET_NAME}\"}}}]}",
      "VisibilityTimeout": "360"
    }
    EOF

    aws sqs set-queue-attributes --queue-url "${SQS_QUEUE_URL}" \
      --region "${CLUSTER_REGION}" --attributes file://sqs-attrs.json
    ```

    {{% alert state="info" %}}
The queue's visibility timeout must be at least as long as the Lambda function's timeout (60 seconds in this guide), or Lambda rejects the event source mapping. AWS recommends a visibility timeout of six times the function timeout.
{{% /alert %}}

1. Send S3 object-created events for the log prefix to the queue.

    ```bash
    cat > notification.json << EOF
    {
      "QueueConfigurations": [{
        "Id": "rosa-cplf-to-sentinel-sqs",
        "QueueArn": "${SQS_QUEUE_ARN}",
        "Events": ["s3:ObjectCreated:*"],
        "Filter": { "Key": { "FilterRules": [{ "Name": "prefix", "Value": "${LOG_PREFIX}/" }]}}
      }]
    }
    EOF

    aws s3api put-bucket-notification-configuration --bucket "${BUCKET_NAME}" \
      --region "${CLUSTER_REGION}" --notification-configuration file://notification.json
    ```

    {{% alert state="warning" %}}
This command replaces the bucket's entire notification configuration. Use a bucket dedicated to these logs.
{{% /alert %}}

1. Create the Lambda function code and package it. The function keeps only Kubernetes audit events (records from the `audit-logs` container) and sets `ClusterId` to the ROSA cluster ID taken from the record's namespace.

    ```bash
    cat > lambda_function.py << 'PYEOF'
    """
    ROSA control plane audit logs -> Microsoft Sentinel (custom table via Logs Ingestion API)
    """
    import os, re, gzip, json, time, urllib.request, urllib.error, urllib.parse
    import boto3

    s3 = boto3.client("s3")

    AAD_TENANT_ID = os.environ["AAD_TENANT_ID"]
    AAD_CLIENT_ID = os.environ["AAD_CLIENT_ID"]
    AAD_CLIENT_SECRET = os.environ["AAD_CLIENT_SECRET"]
    DCE_INGESTION_ENDPOINT = os.environ["DCE_INGESTION_ENDPOINT"]
    DCR_IMMUTABLE_ID = os.environ["DCR_IMMUTABLE_ID"]
    DCR_STREAM_NAME = os.environ.get("DCR_STREAM_NAME", "Custom-ROSAControlPlaneAudit")

    # Control plane namespaces look like ocm-<environment>-<cluster-id>-<cluster-name>
    _NAMESPACE_RE = re.compile(r"^ocm-[a-z]+-([a-z0-9]{32})-")

    _token_cache = {"value": None, "expires_at": 0}

    def _get_token():
        if _token_cache["value"] and time.time() < _token_cache["expires_at"] - 60:
            return _token_cache["value"]
        url = f"https://login.microsoftonline.com/{AAD_TENANT_ID}/oauth2/v2.0/token"
        body = urllib.parse.urlencode({
            "client_id": AAD_CLIENT_ID,
            "client_secret": AAD_CLIENT_SECRET,
            "scope": "https://monitor.azure.com/.default",
            "grant_type": "client_credentials",
        }).encode()
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method="POST"), timeout=10) as resp:
            payload = json.loads(resp.read())
        _token_cache["value"] = payload["access_token"]
        _token_cache["expires_at"] = time.time() + int(payload.get("expires_in", 3600))
        return _token_cache["value"]

    def _cluster_id(wrapper_record):
        namespace = wrapper_record.get("namespace", "") or ""
        match = _NAMESPACE_RE.match(namespace)
        return match.group(1) if match else namespace

    def _to_sentinel_record(wrapper_record, event):
        user, ann = event.get("user", {}) or {}, event.get("annotations", {}) or {}
        return {
            "TimeGenerated": event.get("stageTimestamp") or event.get("requestReceivedTimestamp"),
            "AuditID": event.get("auditID", ""),
            "Stage": event.get("stage", ""),
            "Verb": event.get("verb", ""),
            "RequestURI": event.get("requestURI", ""),
            "UserName": user.get("username", ""),
            "UserGroups": user.get("groups", []),
            "SourceIPs": event.get("sourceIPs", []),
            "UserAgent": event.get("userAgent", ""),
            "ResponseCode": (event.get("responseStatus") or {}).get("code", 0),
            "ObjectRef": event.get("objectRef", {}),
            "AuthorizationDecision": ann.get("authorization.k8s.io/decision", ""),
            "AuthorizationReason": ann.get("authorization.k8s.io/reason", ""),
            "SourceApplication": wrapper_record.get("application", ""),
            "ClusterId": _cluster_id(wrapper_record),
            "RequestReceivedTime": event.get("requestReceivedTimestamp"),
            "StageTime": event.get("stageTimestamp"),
            "RawEvent": event,
        }

    def _extract_audit_records(body_bytes):
        records = json.loads(gzip.decompress(body_bytes))
        out = []
        for r in records:
            if r.get("container_name") != "audit-logs":
                continue
            try:
                event = json.loads(r["message"])
            except (KeyError, json.JSONDecodeError):
                continue
            if event.get("kind") != "Event":
                continue
            out.append(_to_sentinel_record(r, event))
        return out

    MAX_BATCH_BYTES = 800_000

    def _chunk_by_size(records):
        chunk, chunk_bytes = [], 0
        for r in records:
            size = len(json.dumps(r))
            if chunk and chunk_bytes + size > MAX_BATCH_BYTES:
                yield chunk
                chunk, chunk_bytes = [], 0
            chunk.append(r)
            chunk_bytes += size
        if chunk:
            yield chunk

    def _post_batch(token, batch):
        url = f"{DCE_INGESTION_ENDPOINT}/dataCollectionRules/{DCR_IMMUTABLE_ID}/streams/{DCR_STREAM_NAME}?api-version=2023-01-01"
        req = urllib.request.Request(
            url, data=json.dumps(batch).encode(), method="POST",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Sentinel ingestion failed: {e.code} {e.read().decode()[:500]}")

    def handler(event, context):
        token = _get_token()
        processed = 0
        for sqs_record in event["Records"]:
            body = json.loads(sqs_record["body"])
            for s3_event in body.get("Records", []):
                bucket = s3_event["s3"]["bucket"]["name"]
                key = urllib.parse.unquote_plus(s3_event["s3"]["object"]["key"])
                obj = s3.get_object(Bucket=bucket, Key=key)
                batch = _extract_audit_records(obj["Body"].read())
                if not batch:
                    continue
                for chunk in _chunk_by_size(batch):
                    _post_batch(token, chunk)
                    processed += len(chunk)
        return {"processed": processed}
    PYEOF

    zip lambda.zip lambda_function.py
    ```

1. Create the Lambda execution role. It gets the AWS managed policy for reading from SQS and writing logs, plus read access to objects in the log bucket only.

    ```bash
    aws iam create-role --role-name "${LAMBDA_ROLE_NAME}" \
      --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'

    aws iam attach-role-policy --role-name "${LAMBDA_ROLE_NAME}" \
      --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaSQSQueueExecutionRole

    cat > lambda-s3-read-policy.json << EOF
    {
      "Version": "2012-10-17",
      "Statement": [{
        "Effect": "Allow",
        "Action": "s3:GetObject",
        "Resource": "arn:aws:s3:::${BUCKET_NAME}/${LOG_PREFIX}/*"
      }]
    }
    EOF

    aws iam put-role-policy --role-name "${LAMBDA_ROLE_NAME}" \
      --policy-name read-audit-log-bucket \
      --policy-document file://lambda-s3-read-policy.json

    # Give the new role time to propagate before Lambda uses it
    sleep 15
    ```

1. Create the Lambda function and wait until it is active.

    ```bash
    aws lambda create-function \
      --region "${CLUSTER_REGION}" \
      --function-name "${LAMBDA_FUNCTION_NAME}" \
      --runtime python3.12 \
      --handler lambda_function.handler \
      --role "arn:aws:iam::${AWS_ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}" \
      --zip-file fileb://lambda.zip \
      --timeout 60 \
      --memory-size 256 \
      --environment "Variables={AAD_TENANT_ID=${TENANT_ID},AAD_CLIENT_ID=${APP_ID},AAD_CLIENT_SECRET=${CLIENT_SECRET},DCE_INGESTION_ENDPOINT=${DCE_INGESTION_ENDPOINT},DCR_IMMUTABLE_ID=${DCR_IMMUTABLE_ID},DCR_STREAM_NAME=${STREAM_NAME}}" \
      --query FunctionArn --output text

    aws lambda wait function-active-v2 --region "${CLUSTER_REGION}" --function-name "${LAMBDA_FUNCTION_NAME}"
    ```

    If this fails with "The role defined for the function cannot be assumed by Lambda", the new IAM role has not propagated yet. Wait a few seconds and run the command again.

    {{% alert state="info" %}}
The client secret is stored as a Lambda environment variable. For production, consider storing it in AWS Secrets Manager.
{{% /alert %}}

1. Connect the SQS queue to the Lambda function and capture the mapping ID.

    ```bash
    export EVENT_SOURCE_MAPPING_UUID="$(aws lambda create-event-source-mapping \
      --region "${CLUSTER_REGION}" \
      --function-name "${LAMBDA_FUNCTION_NAME}" \
      --event-source-arn "${SQS_QUEUE_ARN}" \
      --batch-size 5 --query UUID --output text)"
    echo "${EVENT_SOURCE_MAPPING_UUID}"
    ```

## Validate the setup

1. Confirm that the event source mapping is enabled.

    ```bash
    aws lambda get-event-source-mapping --region "${CLUSTER_REGION}" \
      --uuid "${EVENT_SOURCE_MAPPING_UUID}" --query State --output text
    ```

    Expected output:

    ```text
    Enabled
    ```

    If the output is `Creating`, wait a few seconds and run the command again.

1. Query the custom table. New log objects are written every few minutes, and the first rows in a new custom table typically appear within 10 minutes. The Monitoring Metrics Publisher role assignment can take up to 30 minutes to take effect; until then, the Lambda function's ingestion requests fail with HTTP 403 and SQS retries them.

    ```bash
    export WORKSPACE_CUSTOMER_ID="$(az monitor log-analytics workspace show \
      --resource-group "${RESOURCE_GROUP}" --workspace-name "${WORKSPACE_NAME}" \
      --query customerId --output tsv)"

    az monitor log-analytics query --workspace "${WORKSPACE_CUSTOMER_ID}" \
      --analytics-query "${TABLE_NAME} | where TimeGenerated > ago(1h) | summarize Rows=count(), Latest=max(TimeGenerated) by ClusterId" \
      --output table
    ```

    The setup is working when the output shows a non-zero `Rows` count for your cluster ID. If no rows appear after 30 minutes, check the Lambda function's logs with `aws logs tail "/aws/lambda/${LAMBDA_FUNCTION_NAME}" --region "${CLUSTER_REGION}" --since 30m`.

You can also browse the data in the Azure portal. In your Log Analytics workspace, select **Logs**, open the **Tables** tab, and under **Custom Logs** select **ROSAControlPlaneAudit_CL**.

![Log Analytics Custom logs](images/log-analytics-logs.png)

## Useful queries

Run these in the **Logs** view of the workspace.

```kql
// Failed or denied requests
ROSAControlPlaneAudit_CL
| where ResponseCode >= 400 or AuthorizationDecision == "forbid"
| project TimeGenerated, UserName, Verb, RequestURI, ResponseCode, AuthorizationReason
| order by TimeGenerated desc
```

```kql
// Activity by source application and verb
ROSAControlPlaneAudit_CL
| summarize count() by SourceApplication, Verb
| order by count_ desc
```

```kql
// Who is creating, updating, or deleting objects
ROSAControlPlaneAudit_CL
| where Verb in ("create", "update", "delete", "patch")
| project TimeGenerated, UserName, Verb, ObjectRef, SourceIPs
| order by TimeGenerated desc
```

## Clean up

{{% alert state="warning" %}}
These commands delete the S3 bucket and every object in it, and the entire resource group, including the Log Analytics workspace, all data collected in it, and any other resources in the group.
{{% /alert %}}

1. Remove the log forwarder.

    ```bash
    rosa delete log-forwarder -c "${CLUSTER_NAME}" "${LOG_FORWARDER_ID}" --yes
    ```

1. Delete the AWS resources.

    ```bash
    aws lambda delete-event-source-mapping --region "${CLUSTER_REGION}" --uuid "${EVENT_SOURCE_MAPPING_UUID}"
    aws lambda delete-function --region "${CLUSTER_REGION}" --function-name "${LAMBDA_FUNCTION_NAME}"
    aws iam delete-role-policy --role-name "${LAMBDA_ROLE_NAME}" --policy-name read-audit-log-bucket
    aws iam detach-role-policy --role-name "${LAMBDA_ROLE_NAME}" \
      --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaSQSQueueExecutionRole
    aws iam delete-role --role-name "${LAMBDA_ROLE_NAME}"
    aws sqs delete-queue --region "${CLUSTER_REGION}" --queue-url "${SQS_QUEUE_URL}"
    aws s3 rb "s3://${BUCKET_NAME}" --force --region "${CLUSTER_REGION}"

    # Delete the function's log group last. Logs from an invocation that was still running
    # can arrive shortly after the function is deleted and recreate the group, so wait first.
    sleep 30
    aws logs delete-log-group --region "${CLUSTER_REGION}" --log-group-name "/aws/lambda/${LAMBDA_FUNCTION_NAME}"
    ```

1. Delete the Azure resources.

    ```bash
    az group delete --name "${RESOURCE_GROUP}" --yes
    az ad app delete --id "${APP_ID}"
    ```

    If your Entra ID admin created the app registration for you, skip `az ad app delete` and ask them to remove it.
