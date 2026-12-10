---
date: '2026-12-09'
title: Post-quantum readiness for managed OpenShift cloud services
description: Why post-quantum protection is on the list now, what is ready on ROSA, ARO, and OpenShift Dedicated, and what a concerned customer should do.
tags: ["ROSA", "ROSA Classic", "ARO", "ARO HCP", "ARO Standard", "OSD"]
authors:
  - Paul Czarkowski
---

This guide covers Red Hat OpenShift Service on AWS (ROSA), ROSA (classic architecture), Azure Red Hat OpenShift (ARO) with hosted control plane, ARO (standard architecture), and OpenShift Dedicated (OSD) on Google Cloud and on AWS. OpenShift behaves the same on each. Two things differ: which architectures can move to OpenShift 5, and which cloud product ends the browser's connection before traffic reaches the cluster.

From OpenShift 4.22, the router can protect new HTTPS connections against someone recording traffic today and decrypting it years from now. The API can do this from 4.20. OpenShift 5.0 turns the handshake on for the API and similar built-in services. FIPS mode skips it, and a router on 4.22 or on 5.0 still needs the check in this guide. The certificates on those sites keep working, as do the signatures on container images and login tokens. Replacing those signatures with post-quantum ones is future work across the industry. For the websites and URLs your users visit, confirm the connection protection now.

If you run ROSA (classic architecture) or ARO (standard architecture), start planning a move to hosted control planes. Those clusters stay on OpenShift 4 and RHCOS 9. Future post-quantum work lands on OpenShift 5 and RHEL 10, which they cannot upgrade to. In the meantime, the checks in this guide apply to your current clusters, whether or not they use hosted control planes, and bring them as far toward post-quantum readiness as any infrastructure can go today.

Red Hat's [accelerated migration guidance](https://access.redhat.com/kb/guidance-on-accelerated-post-quantum-migration) (updated 7 December 2026) and the [OpenShift post-quantum status page](https://access.redhat.com/security/pqc/openshift) are the product sources.

## Why this matters now

The session secret inside HTTPS is built with mathematics that a large quantum computer is expected to break. A copy of today's traffic can be stored and decrypted if that computer arrives while the data still matters. AES-256, which protects data stored in etcd, is a different problem. Current guidance still treats AES-256 as sound. The part to confirm now is the handshake that creates each new session secret.

That handshake is already in the products your users touch. Browsers offer it. Through 2025 and 2026 the cloud edges in front of these clusters turned it on for the browser connection: CloudFront in September 2025, Google Cloud load balancers in October 2026, Azure Front Door by default, and a policy you select on an AWS Application Load Balancer. OpenShift added the same handshake in stages. The API offers it from 4.20, Service Mesh 3.3 from 4.21, and the router can offer it from 4.22. OpenShift 5.0, released on 9 November 2026, turns it on for the API and similar built-in services. Certificates and signatures stay on today's algorithms while that handshake work proceeds. Confirming a website does not wait on a new kind of certificate.

December 2026 is why customers are asking this month. The NSA published [Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF): inventory where cryptography is used, prefer TLS 1.3 with a post-quantum handshake where the platform offers it, keep a larger classical certificate authority until post-quantum authorities are normal, and write down every path that cannot move. The [UK NCSC timeline](https://www.ncsc.gov.uk/guidance/pqc-migration-timelines) is a plan by 2028, the highest-priority migrations by 1 January 2031, and a completed migration by 2035. On 1 December 2026 the NCSC said recent Anthropic research on lattice cryptography does not threaten the deployed post-quantum standards, and that those dates stay. The same statement asks for cryptographic agility, so a platform can change algorithms when the guidance actually changes. How those statements apply to these clusters is in [NSA and UK NCSC guidance](#nsa-and-uk-ncsc-guidance).

A nearby date is easy to mix up with this. In February and March 2027, Microsoft, Chrome, and Edge plan to stop trusting some older certificate-authority keys in public website chains. The replacement is a larger classical authority, not a post-quantum certificate. That check is in [What to do today](#what-to-do-today).

## Two jobs inside HTTPS

A TLS connection does two different jobs. Only the first one is ready.

**Ensure the connection is secret.** This is the part a future quantum computer threatens, if someone kept a copy of the traffic. A post-quantum handshake creates that secret from both today's math and a newer algorithm (ML-KEM), so the connection stays protected if either one holds. TLS 1.3 can do this. TLS 1.2 cannot. A normal browser already offers it. You do not pick the algorithm name.

**Prove you reached the right server.** That is the certificate. Those certificates, and the signatures on container images and login tokens, still use today's algorithms. Replacing them is a future platform change. A post-quantum handshake leaves the certificate as it is.

A site that loads in a browser has only shown that it answered. Use the check in [What to do today](#what-to-do-today) to see whether the handshake was post-quantum.

If a report or an OpenSSL line prints a long name such as `X25519MLKEM768`, that is a specific post-quantum handshake. Any name containing `MLKEM` means this connection used one. You can stop there.

## What is ready

| Path | Status on a current cluster | What to do |
| --- | --- | --- |
| API server and other control-plane connections | Post-quantum handshake from OpenShift 4.20, when the client uses TLS 1.3. OpenShift 5.0 offers it on every built-in TLS profile. FIPS mode skips it. | Test port 6443 when clients reach the API from a network your organization treats as untrusted. |
| Router, for the usual edge and re-encrypt routes | Capable. The OpenShift 5.0 release notes do not turn it on by default. Confirm it on 4.x and on 5.0. A default router policy is a future OpenShift 5.x change, with no minor release named yet. | Test each public URL with the DigiCert checker. Use OpenSSL for a private URL. |
| Passthrough routes | The application does the handshake. The router setting does not apply. | Test the URL the same way as any other website. The application owns the fix. Record a failure on the same list as pod-to-pod traffic. |
| Service Mesh 3.3, between services | Post-quantum handshake on OpenShift 4.21 and later, once mesh is configured for it. Unavailable on FIPS clusters. | Use mesh where traffic between pods crosses nodes and must stay confidential for years. |
| Cluster data stored in etcd | Already protected with AES-256, which current guidance treats as quantum-resistant. | No change. |
| etcd traffic between control-plane members | Still an ordinary handshake. Red Hat lists this as in progress and names no release. On hosted control planes, Red Hat runs this path. | Leave it. You cannot reconfigure it there. |
| Encrypted network between nodes (IPsec) | Still an ordinary handshake. Red Hat lists this as in progress, waiting on the host operating system, and names no release. | Use the mesh for application traffic that must be post-quantum now. |
| Pod-to-pod traffic with no mesh and no IPsec | OpenShift does not add a handshake. The application encrypts this traffic itself, or it does not. | Decide whether your organization treats the network between pods as untrusted. If it does, or if the data must stay secret for many years, write down the app, its owner, whether its own connections are encrypted, and how long that data must stay secret. That list is the inventory. Use it to decide which apps need the mesh. |
| Certificates, image signatures, login tokens | Still today's signatures. | Keep an owner and a chain for each. Protecting HTTPS does not wait on this. |

A TLS setting on the API or the default router does not flow through to every operator or to a passthrough application. Check each one that faces the network.

On hosted control planes the router runs on workers. Read the worker version as well as the control plane version. Newer control plane, older workers, and the public routes can still be on an older router. ARO with hosted control plane allows workers up to two minor versions behind the control plane.

## Which clusters can take OpenShift 5

OpenShift 5.0 turns the post-quantum handshake on for the API and other Go services. It does not document the same default for the router, and it does not finish certificates or signatures. Both of those are future 5.x work. No minor release is named for either one.

[OpenShift 5 for Red Hat cloud services](https://access.redhat.com/kb/7149782) says hosted control planes are the architecture for cloud-service clusters that run OpenShift 5.

| Offering | OpenShift 5 | What a long-lived workload should do |
| --- | --- | --- |
| ROSA with hosted control planes | Supported. New installs, and upgrades from 4.x hosted control planes. 5.0 went GA on 9 November 2026. | Move the worker nodes to RHCOS 10 (RHEL 10), and update frequently so you pick up further post-quantum improvements. |
| ROSA (classic architecture) | Not supported. [ROSA's product docs](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html-single/introduction_to_rosa/index) limit 5.x installs and upgrades to hosted control planes. Getting to 5.x means a new cluster and a workload move. | Start planning that move now. OpenShift 5 and RHEL 10 are where future post-quantum work lands. While you plan, follow [What to do today](#what-to-do-today) on this cluster. 4.22 maintenance ends 31 December 2027, with an optional extension through 30 June 2028. |
| ARO with hosted control plane | Supported. New installs, and upgrades from 4.x hosted control planes. 5.0 is available from [November 2026](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted). | Move the worker nodes to RHCOS 10 (RHEL 10), and update frequently so you pick up further post-quantum improvements. |
| ARO (standard architecture) | Not supported. The published OpenShift 5 calendar is for [ARO with hosted control plane](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted). Getting to 5.x means a new cluster and a workload move. | Start planning that move now. OpenShift 5 and RHEL 10 are where future post-quantum work lands. While you plan, follow [What to do today](#what-to-do-today) on this cluster. |
| OpenShift Dedicated on Google Cloud | Not supported. | Watch for a future product announcement. Follow [What to do today](#what-to-do-today) on the current cluster. |
| OpenShift Dedicated on AWS | What's New lists 4.22 for new clusters and does not document an OpenShift 5 upgrade. | Stay on the Dedicated 4.x lifecycle until Red Hat publishes a 5.x offering. |

## The node operating system

OpenShift 4 nodes run RHCOS 9, built from RHEL 9. On that operating system the system libraries offer a post-quantum handshake only after an extra policy, `DEFAULT:PQ`, is turned on.

New OpenShift 5.0 clusters install RHCOS 10.2. From RHEL 10.1 onward the normal system policy already prefers a post-quantum handshake for TLS and SSH on the node, and the system libraries can check a post-quantum signature. That policy applies to the node operating system. Pods keep the cryptographic libraries in their container images. The cluster still does not issue post-quantum certificates. etcd traffic between control-plane members, and IPsec between nodes, stay on the status in the table above.

An upgraded 5.0 cluster can keep RHCOS 9. Red Hat allows that and marks it deprecated. RHCOS 9 support ends in OpenShift 5.3. When you move, move every node in the same step. A mix of RHCOS 9 and RHCOS 10 is unsupported, and a node cannot move back to RHCOS 9. ROSA (classic architecture) and ARO (standard architecture) never reach that node operating system. Their nodes stay on RHCOS 9 for the rest of the cluster's life.

On a hosted control plane you roll the worker nodes to RHCOS 10. The RHEL 10 policy then applies to the node itself, including SSH and other host services that use the system libraries. The router and your applications run in containers and keep the libraries in those images. Test the website URL after the roll, because that test is of the router container. In FIPS mode, RHEL 10's system libraries can use a post-quantum handshake built on a standard elliptic curve. The handshake OpenShift uses by default is still skipped.

## Where the browser's connection ends

A network is trusted or untrusted according to your organization's security and compliance guidance. Being in AWS, Azure, or Google Cloud does not settle that. This guide always includes a website or URL anyone on the internet can visit. Include a connection that stays inside your cloud account, or on the provider's network between their edge and your cluster, when that guidance says the path is untrusted, or when the data must stay secret for many years.

The [DigiCert post-quantum checker](https://www.digicert.com/pqc-checker) scores the website URL you give it. It does not score the path inside your cloud account after that connection has been decrypted.

For a normal website, a post-quantum result on that public connection is the result that matters. The certificate on it can stay as it is.

| Where the browser connects | Post-quantum handshake | The next connection, into the cluster |
| --- | --- | --- |
| OpenShift router, behind the default Network Load Balancer | The load balancer does not decrypt TLS. The browser talks to the router. On OpenShift 4.22 and later that router is built to offer a post-quantum handshake, except on FIPS clusters. Confirm it with the checker. Red Hat still documents an extra router policy (`DEFAULT:PQ`) on 4.x, and the 5.0 release notes do not remove that step. | There is no second connection. This is the browser's session. |
| Amazon CloudFront | On for every viewer policy since September 2025. Nothing to enable. A TLS 1.3-only policy exists if you want to refuse older clients. | The connection from CloudFront to your cluster is still an ordinary handshake. AWS lists post-quantum support for that hop as not shipped yet. |
| AWS Application Load Balancer | Turn on a post-quantum listener policy. New listeners created in the console already use one. Listeners created by CLI, CloudFormation, CDK, or the AWS Load Balancer controller stay on an older policy until you change it. The policy name to select is `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`. | That same choice also asks the load balancer to use a post-quantum handshake toward the router. The router has to accept it. |
| Azure Front Door | On by default for the browser connection. Older clients still get an ordinary handshake. | Front Door's setting does not cover the connection from Front Door to ARO. |
| Google Cloud load balancer in front of OpenShift Dedicated | On for the browser connection since October 2026. An SSL policy can postpone it until October 2027. | The connection from that load balancer to the cluster is separate. |

CloudFront, an Application Load Balancer, Front Door, or a Google load balancer is worth adding for caching, a web application firewall, or a private path into the cluster. It is not required to get a post-quantum handshake on a public route. A current router already offers the handshake browsers use. Those products also log which handshake a client chose, which the router does not.

They decrypt the browser session and open a new one to the cluster. Fewer parties can record that second session when it stays on the provider's network, such as CloudFront reaching a private load balancer inside your VPC. A public load balancer used as a CloudFront origin is an ordinary TLS connection across the internet. Cached pages cross it when the cache misses. APIs cross it every time. Protect the browser session in every case. Protect the second session when your guidance treats that path as untrusted.

## FIPS clusters

FIPS mode skips the post-quantum handshake that OpenShift uses by default. Service Mesh 3.3's post-quantum option is off on these clusters too.

Some newer system libraries can offer a different post-quantum handshake that a FIPS program may accept. That does not cover the control plane. A working post-quantum handshake is also a separate question from a FIPS certificate or a national-security (CNSA 2.0) approval. Those programs name the exact algorithms and where they may be used.

Until your compliance owner accepts the handshake you observe, list the FIPS cluster as an exception.

## NSA and UK NCSC guidance

The December 2026 NSA advisory is a sequence of actions. It is not a finding that a cluster is CNSA 2.0 compliant. CNSA 2.0, for national security systems, names ML-KEM-1024 for key establishment and ML-DSA-87 for signatures. Neither ROSA nor ARO issues those yet, on classic architecture or on hosted control planes.

Both architectures can carry out the actions that exist today. Inventory where cryptography is used. Move public TLS to TLS 1.3 and use the post-quantum handshake where the platform offers it. Where a post-quantum certificate does not exist yet, the advisory's interim is a larger RSA or P-384 certificate authority. Write down every path that cannot move, and keep it restricted. Hosted control planes and classic or standard clusters can do that list. Doing the list is the current expectation. It is not a completed national-security migration.

The NCSC dates in [Why this matters now](#why-this-matters-now) are unchanged by the 1 December 2026 statement. That statement says the Anthropic lattice papers do not threaten deployed ML-KEM or ML-DSA, and it asks for cryptographic agility, so you can change algorithms when the research or the guidance actually changes.

That agility is why ROSA (classic architecture) and ARO (standard architecture) should plan the move to hosted control planes and RHEL 10 now. Those clusters can meet today's actions. They cannot take the next platform updates if the guidance tightens. The research is not a reason to turn off the algorithms you use today, and it is not a reason to wait.

## What to do today

Work in this order.

1. **List every website and URL, and what answers the connection.** Router, CloudFront, Application Load Balancer, Front Door, Google load balancer, or the application itself (a passthrough route). For each URL, write down the owner, who issued the certificate, and how long the data must stay secret. Include the API if it is reachable outside your network, Service Mesh entry points, and databases or identity providers the cluster calls over the internet.

2. **Test each public URL with the [DigiCert post-quantum checker](https://www.digicert.com/pqc-checker).** Run it once for every website that anyone on the internet can open. A pass means that checker got a post-quantum handshake. One old client can still fail on the same site. The checker runs on the public internet, so it cannot open a private URL or a private API.

    For a private URL, run OpenSSL 3.5 or later from a machine that can reach it, such as a host on your VPN or inside the VPC:

    ```bash
    openssl s_client -connect apps.example.com:443 -servername apps.example.com \
      -groups X25519MLKEM768 -tls1_3 </dev/null 2>/dev/null | grep -i group
    ```

    Use the API hostname and port 6443 for a private API. A line containing `MLKEM` means this handshake was post-quantum. OpenSSL older than 3.5 will not offer that handshake, so a missing result can be the machine you ran the command from rather than the cluster.

    On the cluster, check the version and, when the router answers that URL, the list it was started with:

    ```bash
    oc get clusterversion version
    oc -n openshift-ingress get deploy router-default -o yaml | grep -A1 ROUTER_CURVES
    ```

    An additional ingress controller is the deployment `router-<name>`. That list is what the router can offer. The OpenSSL line is what the handshake used.

    A passthrough route uses this same test. The application owns the fix. Record a failure the same way as pod-to-pod traffic: the app, its owner, whether the connection is post-quantum, and how long the data must stay secret.

3. **If the router answers the URL and the check fails,** upgrade to 4.22 or later, or to 5.x, and test again. Red Hat's December 2026 guidance still says the router on Red Hat Enterprise Linux 9 needs its container policy set to `DEFAULT:PQ`, then another test. On a managed cluster the ingress operator owns that pod. Open a support case with the version, the OpenSSL output, and whether the cluster is in FIPS mode. Leave the router deployment alone.

4. **Optionally require TLS 1.3 for the API, the console, and selected applications.** This does not turn on the post-quantum handshake by itself. It removes TLS 1.2, which cannot use that handshake. A TLS 1.3 client that does not offer a post-quantum handshake still connects. Current `oc`, `kubectl`, and current desktop browsers already speak TLS 1.3. Test the change hard before you keep it. CI jobs, Terraform, Ansible, GitOps, Advanced Cluster Management, corporate TLS proxies, and older language runtimes also call the API. Anything that only speaks TLS 1.2 loses access.

    From OpenShift 4.19, including on a hosted control plane, set the profile in the cluster you log into. Red Hat still runs that API. [ROSA documents](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/security_and_compliance/rosa-specifying-tls-for-cluster) that this setting applies to the API and OAuth endpoints.

    ```yaml
    apiVersion: config.openshift.io/v1
    kind: APIServer
    metadata:
      name: cluster
    spec:
      tlsSecurityProfile:
        type: Modern
        modern: {}
    ```

    If the default router has no TLS profile of its own, it copies this setting, and every application URL on that router requires TLS 1.3 as well. Move application routes onto their own routers first, then decide per application. The default router can stay limited to cluster URLs such as the console and the login page, and those can require TLS 1.3 along with the API, because the people who open them are on managed machines. An application whose users include a partner, a device, or an old client stays on a router that still allows TLS 1.2. Passthrough routes ignore the router profile either way. Additional routers are covered in the [ROSA](/experts/rosa/ingress-controller/), [ARO](/experts/aro/additional-ingress-controller/), and [OpenShift Dedicated](/experts/osd/ingress-controller/) ingress guides.

5. **If a cloud service answers the URL,** confirm the row in the table above, then run the checker against that website. Apply the same test to the follow-on connection when your guidance treats that path as untrusted. A follow-on connection that uses a public load balancer on the internet is the usual case for that. Moving the origin to a private address shortens who can record it. It does not make the handshake post-quantum.

6. **Look at public certificate chains before the 2027 browser deadlines.** Microsoft plans to stop trusting some older certificate-authority keys on 23 February 2027. Chrome and Edge plan to stop trusting public website chains that contain the same kind of authority key on 15 March 2027. This is about the authority in the chain, not the website certificate itself. If your chain is affected, ask the certificate provider for a replacement authority. Red Hat points at a larger RSA authority or a larger elliptic-curve authority as the stand-in until post-quantum authorities are normal. Test issuance and client trust before you cut over.

7. **Add Service Mesh 3.3** on OpenShift 4.21 or later when your organization treats the network between pods as untrusted, or when that traffic must stay secret for years. Skip this on a FIPS cluster. Pods outside the mesh are unchanged.

8. **Plan the move to hosted control planes and RHEL 10 if you are on ROSA (classic architecture) or ARO (standard architecture).** Those clusters can follow the current NSA actions and the NCSC timeline. They cannot upgrade to OpenShift 5 or to RHEL 10, which is where future post-quantum updates will land if the guidance tightens. There is no in-place conversion. Start a hosted control plane cluster beside the one you have and move workloads with the GitOps and backup tooling you already use. On that cluster, move the worker nodes to RHCOS 10 (RHEL 10) and update frequently so you pick up further post-quantum improvements. Steps 1 through 7 still apply to the classic or standard cluster while that plan is underway. OpenShift Dedicated on Google Cloud does not support OpenShift 5. Watch for a future product announcement. OpenShift Dedicated on AWS stays on its published 4.x lifecycle until Red Hat documents a 5.x path.

9. **Write down what you cannot move.** For each exception record the owner, what is still ordinary cryptography, who can reach it, how long the data lives, and the replacement plan. Old clients that only speak TLS 1.2, FIPS clusters, passthrough applications that fail the handshake test, pod-to-pod paths you cannot put on the mesh, and ordinary handshakes on a public origin belong on that list. Keep the strongest setting those peers support, and limit who can reach them.

## What to leave alone

Leave today's certificate algorithms in place. The December 2026 NSA advisory and the UK NCSC statement of 1 December 2026 do not name a broken deployed algorithm. The NCSC said the Anthropic lattice papers do not threaten deployed ML-KEM or ML-DSA. Replacing every certificate, or turning off older key types that clients still need, creates an outage without closing a hole you can point at.

A post-quantum handshake protects new connections from the moment you enable it. Copies of traffic recorded before that stay readable to whoever recorded them.

Call a cluster post-quantum only for the connections you tested. Certificates, image signatures, login tokens, etcd traffic between control-plane members, and node IPsec are still on today's cryptography.

## Sources

* [Red Hat guidance on accelerated post-quantum migration](https://access.redhat.com/kb/guidance-on-accelerated-post-quantum-migration)
* [OpenShift post-quantum status](https://access.redhat.com/security/pqc/openshift)
* [2026 update: The road to quantum-safe cryptography in Red Hat OpenShift](https://www.redhat.com/en/blog/road-to-quantum-safe-cryptography-red-hat-openshift)
* [OpenShift 5.0 release notes](https://docs.redhat.com/en/documentation/openshift_container_platform/5.0/html/release_notes/ocp-5-0-release-notes)
* [Updating the cluster to RHCOS 10](https://docs.redhat.com/en/documentation/openshift_container_platform/5.0/html/machine_configuration/mco-image-streams)
* [RHEL post-quantum status](https://access.redhat.com/security/pqc/rhel)
* [OpenShift 5 for Red Hat OpenShift cloud services](https://access.redhat.com/kb/7149782)
* [Introduction to ROSA (OpenShift 5 availability by architecture)](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html-single/introduction_to_rosa/index)
* [ROSA: specifying TLS for the API and OAuth endpoints](https://docs.redhat.com/en/documentation/red_hat_openshift_service_on_aws/4/html/security_and_compliance/rosa-specifying-tls-for-cluster)
* [ARO with hosted control plane lifecycle](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted)
* [CloudFront viewer protocols and ciphers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/secure-connections-supported-viewer-protocols-ciphers.html)
* [AWS post-quantum confidentiality](https://aws.amazon.com/security/post-quantum-cryptography/aws-pq-readiness-confidentiality/)
* [ALB security policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)
* [Azure Front Door TLS key exchange policy](https://learn.microsoft.com/en-us/azure/frontdoor/tls-key-exchange-policy)
* [Google Cloud post-quantum key exchange on load balancers](https://docs.cloud.google.com/load-balancing/docs/post-quantum-tls)
* [DigiCert PQC checker](https://www.digicert.com/pqc-checker)
* [NSA, Immediate Actions to Push Toward Post-Quantum (December 2026)](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF)
* [UK NCSC timelines for migration to post-quantum cryptography](https://www.ncsc.gov.uk/guidance/pqc-migration-timelines)
* [UK NCSC statement on recent post-quantum cryptography research (1 December 2026)](https://www.ncsc.gov.uk/news/ncsc-statement-on-recent-post-quantum-cryptography-research)
