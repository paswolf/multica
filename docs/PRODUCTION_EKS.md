# Multica on Amazon EKS: production deployment design

_Design proposal, 12 December 2026. The same design on Amazon ECS, with every user coming in through Zscaler ZPA: [PRODUCTION_ECS.md](PRODUCTION_ECS.md)._

## Summary

Multica runs on a dedicated Amazon EKS cluster in one region across three Availability Zones. The workloads are two stateless deployments from the paswolf fork's Helm chart: a Next.js frontend and a Go backend. All state lives in managed services:

- Amazon RDS for PostgreSQL 17 (Multi-AZ) holds the data.
- Amazon S3 holds attachments.
- ElastiCache Serverless for Valkey carries realtime fan-out between backend pods.
- Amazon SES sends the login codes.
- AWS KMS encrypts the secrets that users give their agents.

The design rests on six choices:

- **No general route to the internet.** Nodes and pods reach AWS only through VPC endpoints. The one way out is HTTPS to Slack, for Multica's Slack integration: AWS Network Firewall passes only Slack's domains, then a NAT gateway. The fork already turns off telemetry, product analytics, VCS integration and the community theme store; anything else that tries to leave is dropped at the firewall, even if a setting regresses. The endpoints cost about $175 a month more than NAT gateways would; the Slack path adds about $292.
- **One hostname, one load balancer.** Terraform owns the Application Load Balancer, its certificate, the WAF web ACL and the DNS record. Inside the cluster, the AWS Load Balancer Controller only registers pod IPs as targets. WebSocket paths go straight to the backend; every other path goes to the frontend.
- **Direct database connections.** There is no RDS Proxy or PgBouncer in front of the database: Multica holds session-level advisory locks for migrations and background jobs, which a transaction pooler breaks and RDS Proxy pins.
- **Plain EKS building blocks.** EKS 1.37 runs a managed node group on Graviton (m8g) instances. Pods get AWS access through EKS Pod Identity, and the External Secrets Operator syncs credentials from Secrets Manager.
- **Encrypted agent secrets.** Multica's built-in envelope encryption seals agent environment variables and MCP configs with data keys that a KMS key wraps.
- **Login codes by email.** SES sends them from a DKIM-signed company subdomain, so nobody has to read codes out of pod logs.

The fixed baseline is about **$1,157 a month** in us-east-1 at on-demand prices, $292 of it for the Slack path, before logs, data transfer and storage growth (see [Sizing and cost](#sizing-and-cost)). AWS facts and prices were checked on 12 December 2026, Network Firewall's on 13 December 2026.

A [lean variant](#lean-variant) costs about **$245 a month**. It runs one backend pod on two small nodes and a single-AZ database. AWS and Slack traffic leaves through a NAT gateway, filtered by name with Route 53 Resolver DNS Firewall instead of a firewall. It keeps Multica's own protections. It gives up two things: surviving the loss of the database's zone without a manual restore, and filtering connections rather than just lookups. For about $330, a Multi-AZ database and a second NAT gateway bring back the first.

Four things to know before approving:

- **Upgrades cause a short outage.** The chart replaces every backend pod at once, so each Multica upgrade briefly interrupts service while migrations run. Database migrations are one-way: rolling back a release means restoring a snapshot.
- **Agents do not run in this cluster.** Users run the Multica daemon and their AI coding tools on their own machines. Issue content reaches whichever AI provider those tools use, so governing that is a policy question outside this design.
- **No company SSO.** Multica signs users in with email codes or Google only; it has no SAML or generic OIDC.
- **SES needs lead time.** Leaving the SES sandbox takes up to 96 hours for a first answer, so request production access first.

The decisions still open are listed under [Rollout plan and open decisions](#rollout-plan-and-open-decisions).

## Architecture

![Multica on EKS: request path and AWS services](assets/production/eks-architecture.png)

_The diagram predates the Slack path: it does not show the Network Firewall endpoint and the NAT gateway described under [Network](#network)._

Browsers, the desktop app and agent daemons reach Multica only through the load balancer. The frontend proxies API calls to the backend. Only the backend talks to the database and Valkey; the backend, the nodes and the cluster add-ons reach AWS through the VPC endpoints, which sit in the private app subnets. The backend's Slack connections leave through the firewall.

## Network

**Region.** This design assumes us-east-1 (N. Virginia). Everything it uses is available there, including the SES SMTP endpoint. The SES SMTP VPC endpoint does not support use1-az2, use1-az3 or use1-az5, so build the VPC in use1-az1, use1-az4 and use1-az6. These are AZ IDs; each account maps them to its own AZ names.

**VPC.** Take one VPC from the company's IP address plan, sized at least /16, that does not overlap the corporate network, so VPN or Transit Gateway routing works later. Use three Availability Zones, each with three subnet tiers, plus two small tiers in one zone for the Slack path:

| Tier | Size per AZ (example) | Holds | Route to the internet |
| --- | --- | --- | --- |
| Public | /24 | ALB nodes; omit this tier if the ALB is internal | Internet gateway, inbound only |
| Egress | /28, one AZ | the NAT gateway for Slack | Internet gateway |
| Firewall | /28, one AZ | the Network Firewall endpoint | the NAT gateway |
| Private app | /19 | EKS nodes, pods and the interface endpoints | the firewall endpoint, which passes only Slack |
| Private data | /24 | RDS and ElastiCache | None |

The app tier is large because the VPC CNI gives every pod its own VPC address.

**AWS through endpoints.** Nothing in the cluster needs the internet to reach AWS, because each component uses a VPC endpoint:

- Nodes pull images from ECR (`ecr.api`, `ecr.dkr`, with layers served from S3).
- The VPC CNI manages network interfaces through the EC2 API (`ec2`).
- Nodes and pods also need the EKS API (`eks`), EKS Pod Identity (`eks-auth`) and STS (`sts`).
- The Load Balancer Controller registers targets through `elasticloadbalancing`.
- External Secrets reads Secrets Manager (`secretsmanager`).
- The backend calls KMS (`kms`) and S3 (gateway endpoint) and sends mail through SES (`email-smtp`).
- The CloudWatch Observability add-on writes logs (`logs`) and metrics (`monitoring`), and traces to X-Ray (`xray`) for Application Signals and OTLP, which its version 8 turns on by default ([CloudWatch interface endpoints](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-interface-VPC.html)).

The EKS guide [Deploy private clusters with limited internet access](https://docs.aws.amazon.com/eks/latest/userguide/private-clusters.html) lists the endpoints the cluster itself needs; `kms`, `secretsmanager` and `email-smtp` serve Multica and External Secrets. Turn on private DNS for every interface endpoint so the normal AWS hostnames resolve to it. A test deployment of the same fork already runs with the backend's egress limited to the database and a few named hosts.

That makes 13 interface endpoints in 3 AZs. At $0.01 per endpoint per AZ per hour, they cost $285 **a month**, plus $0.01 per GB processed ([PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/)). The S3 gateway endpoint is free. If the network team already runs shared endpoints in a central VPC, use those instead.

Running without general egress has these consequences, each handled later in this document:

- **Every image must already be in ECR.** That covers Multica's images and also the add-on images: the Load Balancer Controller's comes from public ECR and External Secrets' from ghcr.io. Copy them in the release pipeline rather than relying on an ECR pull-through cache. AWS notes that a pull-through cache's first pull may need a route to the internet ([ECR pull-through cache](https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache.html)).
- **The Load Balancer Controller runs with `enable-shield`, `enable-waf` and `enable-wafv2` set to false,** as the private-cluster guide says. Terraform attaches the WAF web ACL instead.
- **The node group has a fixed size.** Cluster Autoscaler would need the `autoscaling` endpoint and a static instance list.
- **Operators and CI reach the private Kubernetes API through the VPN, Transit Gateway or a runner inside the VPC.** An Argo CD inside this cluster could not reach Git.
- **Some optional features stay off because they need the internet:**
  - Google sign-in: the backend verifies the login with Google.
  - The server-side LLM assist.
  - Chat-platform integrations other than Slack.

  Turning any of them on means adding its domains to the firewall's allowlist.
- **If you set an S3 gateway endpoint policy, it must allow ECR's layer bucket** (`prod-us-east-1-starport-layer-bucket`) next to the attachments bucket.

**Egress for Slack.** Multica's Slack integration connects out to Slack over Socket Mode, so Slack needs no inbound path and no public Request URL. The backend needs HTTPS to `slack.com` (the Web API) and to its subdomains: the Socket Mode WebSockets (`wss-primary.slack.com`, `wss-backup.slack.com`) and file transfers (`files.slack.com`). Slack publishes no fixed address ranges for these, so the filter has to work on names, which network policies and security groups cannot do.

- **Route.** The private app subnets' default route points at the firewall endpoint in the firewall subnet. The firewall subnet routes to the NAT gateway in the egress subnet, and the egress subnet routes the app subnets' ranges back to the firewall endpoint, so both directions pass the firewall. The NAT gateway gets a subnet of its own because that return route must not apply to the ALB's subnets: it would send the ALB's traffic to the pods through the firewall.
- **Rules.** One stateful domain-list rule group in allowlist mode, matching the TLS server name (SNI) and the HTTP Host header, lists `slack.com` and `.slack.com` (the leading dot covers every subdomain). Use strict rule order with a default action that drops established connections: the TLS handshake then reaches the rule group, and anything not on the list is refused. A default that drops every packet would stop connections before the server name is seen. A client can fake the server name; Network Firewall's resolved-IP validation (`AWS_ROUTE_53_RESOLVED_DOMAIN`) guards against that, but needs a Route 53 Resolver rule group ([Network Firewall domain lists](https://docs.aws.amazon.com/network-firewall/latest/developerguide/stateful-rule-groups-domain-names.html)).
- **One Availability Zone.** Slack is not on Multica's critical path. If the firewall's zone fails, Slack messages wait until it is back, and the rest of Multica keeps working. Pods in the other two zones cross zones to reach the endpoint. A firewall endpoint in each zone would triple the hourly charge.
- **AWS stays on the endpoints.** The allowlist names only Slack. Sending AWS traffic through the firewall instead would put AWS's service domains on the list and every image pull and S3 transfer under per-GB firewall charges.
- **Cost.** The firewall endpoint costs $0.395 an hour, $288 a month, plus $0.065 per GB inspected ([Network Firewall pricing](https://aws.amazon.com/network-firewall/pricing/)). A NAT gateway chained to the firewall pays no hourly or processing charge of its own; its public IPv4 address still costs $0.005 an hour. Chat traffic is small, so the per-GB charges, the cross-zone transfer and the data transfer out stay minor next to the hourly charge.
- **Logs.** Send the firewall's alert and flow logs to CloudWatch Logs. A refused connection shows up there with the server name it asked for.
- **Several replicas.** Each Slack app holds one Socket Mode connection, on one backend pod at a time: the backend takes a lease on it in the database, so two replicas never receive the same event twice.

If the network team already runs central inspected egress, for example a Transit Gateway to an inspection VPC, allowlist the Slack domains there and drop the firewall and NAT gateway from this VPC.

**Flow logs.** Turn on VPC Flow Logs for the VPC. With the firewall's logs, they are the evidence that only Slack traffic leaves, and the first place to look when a connection is refused.

## Security groups and network policies

Two layers control traffic. Security groups decide which machines may talk to which. Kubernetes network policies then decide which pods may use that. The examples assume the VPC 10.40.0.0/16, with the public subnets inside 10.40.0.0/22 and the data subnets inside 10.40.128.0/22.

**Security groups** (Terraform; all are stateful):

| Group | Attached to | Inbound |
| --- | --- | --- |
| `alb` | the ALB | 443, and 80 for the redirect, from the client ranges: anywhere for an internet-facing ALB, the corporate and VPN ranges for an internal one |
| `nodes` | the managed node group | 3000 and 8080 from `alb`; plus the node-to-node and control-plane rules EKS needs, which the EKS cluster security group provides |
| `rds` | the database | 5432 from `nodes` |
| `valkey` | ElastiCache | 6379 and 6380 from `nodes` |
| `endpoints` | the interface endpoints | 443 and 465 (SES SMTP) from `nodes` |
| EKS cluster SG | the private API endpoint | 443 from the VPN and CI runner ranges |

Restrict the `alb` group's outbound rules to `nodes` on 3000 and 8080. Pods share their node's security groups (the VPC CNI default), so `rds` trusts every pod on the nodes. That is acceptable on a cluster dedicated to Multica, because the network policies below narrow it to the backend. On a shared cluster, give the backend its own group with Security Groups for Pods and let `rds` trust only that group.

**Network policies** are enforced by the VPC CNI. Turn them on in the `vpc-cni` add-on configuration with `{"enableNetworkPolicy": "true"}` ([VPC CNI network policies](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html)). The `multica` namespace gets:

- **A default policy** that denies all ingress and egress, except DNS to the CoreDNS pods (`k8s-app: kube-dns` in `kube-system`) on port 53, UDP and TCP.
- **Frontend:** ingress on 3000 from the ALB's subnets, and egress on 8080 to the backend pods.
- **Backend:** ingress on 8080 from the ALB's subnets and from the frontend pods. Egress goes to the data subnets on 5432, 6379 and 6380, and to any address on 443 and 465. What answers there is the interface endpoints, S3 through the gateway endpoint and, through the firewall, Slack and nothing else.
- **AWS credentials:** every pod that uses Pod Identity also needs egress to the Pod Identity agent on its node, `169.254.170.23` on TCP port 80 ([agent network policies](https://docs.aws.amazon.com/eks/latest/userguide/agents-network-policies.html)). Without it, the backend gets no AWS credentials: S3 and KMS calls fail, and once a data key exists the backend does not start.
- **Key service:** egress to the data subnets on 5432, to the Pod Identity agent, and to any address on 443.

The backend policy as a manifest:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: multica-backend
  namespace: multica
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/instance: multica
      app.kubernetes.io/component: backend
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        - ipBlock: {cidr: 10.40.0.0/22}        # ALB subnets
        - podSelector:
            matchLabels:
              app.kubernetes.io/instance: multica
              app.kubernetes.io/component: frontend
      ports: [{port: 8080, protocol: TCP}]
  egress:
    - to: [{ipBlock: {cidr: 10.40.128.0/22}}]  # RDS and Valkey
      ports: [{port: 5432, protocol: TCP}, {port: 6379, protocol: TCP}, {port: 6380, protocol: TCP}]
    - to: [{ipBlock: {cidr: 169.254.170.23/32}}]  # EKS Pod Identity agent
      ports: [{port: 80, protocol: TCP}]
    - to: [{ipBlock: {cidr: 0.0.0.0/0}}]       # endpoints, S3, and Slack through the firewall
      ports: [{port: 443, protocol: TCP}, {port: 465, protocol: TCP}]
```

For an internal ALB, replace the ALB subnets with the private subnets the ALB lives in.

The VPC CNI's implementation has documented limits:

- **A new pod starts without enforcement.** In the default standard mode, its traffic is allowed until its policies are programmed. Strict mode starts pods denied, but then every pod, CoreDNS included, needs explicit policies. An AWS re:Post article sets it through the add-on configuration, `{"enableNetworkPolicy": "true", "env": {"NETWORK_POLICY_ENFORCING_MODE": "strict"}}` ([re:Post](https://repost.aws/articles/ARq5x53--OSPihwF3Y8C50wg/troubleshooting-kubernetes-network-policies-enforcing-policies-in-amazon-eks)); test it in the pilot. Traffic leaving the VPC still meets the firewall, so the gap matters mostly inside the VPC.
- **A Service's port must equal its container port.** Multica's Services already do this (3000 and 8080).
- **Rules that select a Service by pod labels need matching Service selectors.** The Service's selector must contain every label in the policy's `podSelector`, which holds for the labels used above.
- **There are no domain-name (FQDN) rules on standard clusters.** They exist only on EKS Auto Mode.

## EKS cluster

**Version.** Use Kubernetes 1.37, the newest EKS version. Its standard support runs until 1 December 2027 and extended support until 1 December 2028 ([EKS versions](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html)).

- **Upgrade yearly to stay cheap.** The control plane costs $0.10 an hour in standard support and $0.60 in extended support. Standard support lasts 14 months, so plan at least one minor upgrade a year.
- **Extended support starts automatically.** Clusters move into it by default (upgrade policy `EXTENDED`).
- **Nodes are never upgraded for you.** When extended support ends, AWS upgrades the control plane, but not the nodes.

**Compute.** One EKS managed node group of three m8g.large instances (Graviton, 2 vCPU and 8 GiB each, $0.0898 an hour in us-east-1), one per Availability Zone, at a fixed size.

- **AMI:** use Bottlerocket or Amazon Linux 2023 for arm64. The fork publishes its images for both amd64 and arm64.
- **Capacity:** the chart's default requests (100m CPU and 256 MiB per pod) leave ample room for two frontend pods, two backend pods, the add-ons and a rolling update.
- **Instance metadata:**
  - Require IMDSv2 with a hop limit of 1 so pods cannot borrow the node's role.
  - Give the Load Balancer Controller its region and VPC ID in its Helm values, since it cannot read them from instance metadata.
  - Set `AWS_REGION` for the backend for the same reason.
- **Disks:** encrypt the node volumes (EBS encryption by default for the account).

**Why not EKS Auto Mode.** Auto Mode runs the nodes, the Pod Identity agent, load balancing and network policies for you, for a management fee per instance ([Auto Mode](https://docs.aws.amazon.com/eks/latest/userguide/automode.html)). It is a reasonable alternative, but differs in ways this design relies on:

- **Nodes:** they live at most 21 days and offer no SSH or SSM access.
- **Private operation:** its behavior with no internet route is not covered by the private-cluster guide.

Managed node groups are documented end to end for private clusters, so this design uses them.

**Access.**

- **API endpoint:** private only. Operators come in over the VPN or Transit Gateway, and CI through a runner inside the VPC. If that is not possible yet, keep a public endpoint restricted to at most 40 CIDR ranges ([EKS quotas](https://docs.aws.amazon.com/general/latest/gr/eks.html)).
- **Authentication:** use access entries (authentication mode `API`) instead of the deprecated `aws-auth` ConfigMap. Switching to access entries cannot be undone.
- **Who gets what:**
  - Platform administrators get `AmazonEKSClusterAdminPolicy`. They own the `multica` namespace, with its readiness-gate label, and its network policies.
  - The Multica deployment role gets an access entry with the Kubernetes group `multica-deployers`. A RoleBinding in `multica` gives that group a Role over the chart's resources and the manifests under [Deploying Multica](#deploying-multica). AWS's namespace-scoped edit access policy does not fit: it covers neither TargetGroupBindings nor ExternalSecrets ([access policy permissions](https://docs.aws.amazon.com/eks/latest/userguide/access-policy-permissions.html)).

**Encryption and logs.**

- **Encryption:** EKS already envelope-encrypts all Kubernetes API data with an AWS-owned KMS key. A customer-managed key is optional. If one is used, disabling it degrades the cluster and deleting it makes the data unrecoverable ([envelope encryption](https://docs.aws.amazon.com/eks/latest/userguide/envelope-encryption.html)).
- **Control-plane logs:** all five types are off by default. Turn on `audit` and `authenticator`.

**Add-ons.**

| Component | Installed as | Notes |
| --- | --- | --- |
| VPC CNI | EKS add-on | `enableNetworkPolicy: "true"` |
| CoreDNS, kube-proxy | EKS add-ons | defaults |
| EKS Pod Identity Agent | EKS add-on | the node role needs `eks-auth:AssumeRoleForPodIdentity`, which `AmazonEKSWorkerNodePolicy` includes |
| Amazon CloudWatch Observability | EKS add-on | ships container logs, metrics and traces through the `logs`, `monitoring` and `xray` endpoints; an existing log shipper works too |
| AWS Load Balancer Controller 3.7.1 | Helm | used only for TargetGroupBinding; `enable-shield`, `enable-waf` and `enable-wafv2` false |
| External Secrets Operator | Helm (no EKS add-on exists) | reads Secrets Manager |

The EBS CSI driver is not needed: once attachments go to S3, Multica keeps no volumes.

**Pod Identity.** AWS recommends EKS Pod Identity for giving pods AWS access ([Pod Identity](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html)). Multica's Go SDK (aws-sdk-go-v2, config module 1.33.4) is well past the minimum that supports it (1.25.0). Each role trusts `pods.eks.amazonaws.com` for `sts:AssumeRole` and `sts:TagSession`.

| Namespace / service account | IAM role may |
| --- | --- |
| `multica` / `multica-backend` | read, write, list and delete objects in the attachments bucket, using `multica-s3` through S3 (details under Attachments); unwrap data keys with `multica-data-keys` (details under Encryption) |
| `multica` / `multica-key-service` | wrap new data keys with `multica-data-keys` |
| `external-secrets` / `external-secrets` | read the `multica/*` secrets in Secrets Manager and decrypt them with their key |
| `kube-system` / `aws-load-balancer-controller` | the controller's published IAM policy |
| `amazon-cloudwatch` / `cloudwatch-agent` | the AWS managed policy `CloudWatchAgentServerPolicy` ([add-on setup](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/install-CloudWatch-Observability-EKS-addon.html)) |

External Secrets uses its controller's role for every namespace. A store can also assume a role of its own through its `role` field ([ESO and AWS](https://external-secrets.io/latest/provider/aws-access/)); on a cluster dedicated to Multica, the controller's role is enough.

## Database: RDS for PostgreSQL

**Engine.** Use RDS for PostgreSQL 17, the version Multica requires. Standard support for 17 on RDS runs until 28 February 2030 ([release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html)). Multica does not use pgvector; a stock engine is enough.

**Deployment option.** Use a Multi-AZ DB instance on db.m8g.large (2 vCPU, 8 GiB), at $0.336 an hour in us-east-1, or $245 a month.

| Option | Failover | Trade-offs |
| --- | --- | --- |
| **Multi-AZ DB instance** (recommended) | typically 60 to 120 seconds | Standby not readable; any instance class, including Graviton m8g; storage autoscaling; AWS Backup continuous backup and cross-Region copy |
| Multi-AZ DB cluster | typically under 35 seconds | Two readable standbys; only instance classes with local NVMe (m6gd, m8gd and similar, not m7g or m8g); no storage autoscaling; AWS Backup offers neither continuous backup nor cross-Region copy for it |
| Aurora PostgreSQL | typically under 60 seconds, often under 30, with a replica | Different storage and pricing model; not evaluated here |

A minute or two of failover after an Availability Zone failure is acceptable for a task tracker. The DB cluster's faster failover would cost the cheaper Graviton classes and the backup copies. Sources: [Multi-AZ instance failover](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html) and [Multi-AZ DB cluster limitations](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts.Limitations.html).

**Storage.** Start with 100 GiB of gp3 and storage autoscaling up to a ceiling you choose. Below 400 GiB, gp3 gives a baseline of 3,000 IOPS and 125 MiB/s. Multi-AZ gp3 costs $0.23 per GB-month, so $23 a month at 100 GiB.

**Encryption at rest.** Encrypt with the customer-managed key `multica-rds` at creation. Both the encryption and the key choice are fixed for the instance's life; changing either later means a snapshot copy and restore, or a blue/green deployment. If the key is disabled, the instance becomes inaccessible after 2 hours and unrecoverable after 7 days.

**TLS.** `rds.force_ssl` is on by default from PostgreSQL 15, so the server already refuses plaintext. The client must also verify the server, because PostgreSQL clients default to `sslmode=prefer`.

1. Put the regional CA bundle ([us-east-1-bundle.pem](https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem)) in a ConfigMap `rds-ca`, keeping the file name as its key: `kubectl create configmap rds-ca -n multica --from-file=us-east-1-bundle.pem`.
2. Mount it with the chart's `backend.extraCACerts.configMap`; it appears under `/etc/multica/ca-certs`.
3. Point the connection string at the file:

```text
postgres://multica:<password>@<instance>.<id>.us-east-1.rds.amazonaws.com:5432/multica?sslmode=verify-full&sslrootcert=/etc/multica/ca-certs/us-east-1-bundle.pem
```

Multica also passes the certificates it finds under `/etc/multica/ca-certs` to agent daemons, for cloning Git repositories behind an internal CA. Daemons will therefore trust Amazon's RDS CAs as well. That is harmless, but worth knowing.

**No RDS Proxy, no PgBouncer.** The backend connects directly to the instance endpoint. Each backend process keeps its own pool of at most 25 connections (`DATABASE_MAX_CONNS`), so two pods stay far below the instance's connection limit. A pooler would add nothing and would break things:

- **PgBouncer in transaction mode breaks the advisory locks.** Multica takes session-level advisory locks: the migrator holds `pg_advisory_lock` while it migrates, and several background jobs use `pg_try_advisory_lock` so only one replica runs them. A transaction pooler hands the next statement to whichever server connection is free, so a lock can be taken on one connection and released on another, or never released. Multica's self-hosting guide says a pooler lets you raise the pool size, but it does not mention this.
- **RDS Proxy pins those sessions.** It keeps any session that calls `pg_advisory_lock` or `pg_try_advisory_lock` on one database connection for as long as the client stays connected. Pinned connections are not multiplexed, which removes the point of the proxy.

Sources: [RDS Proxy pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html).

**Extensions.** `pgcrypto` and `pg_trgm` are required, and both are trusted on RDS. The `multica` role, as owner of its database, installs them during the first migration without `rds_superuser` ([RDS extensions](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.FeatureSupport.Extensions.html)). The optional `pg_bigm` improves search for Chinese, Japanese and Korean text. It is available on RDS 17 but not trusted: if you want it, create it as the master user before the first deployment; Multica's migration uses `IF NOT EXISTS` and carries on. Do not install `pg_cron`: Multica runs its usage rollups in-process.

**Roles.**

- **Master user:** RDS manages its password in Secrets Manager and rotates it every 7 days by default. Only administrators use it.
- **Application:** Multica gets its own role and database. The same role runs migrations, because the backend migrates on start with the same connection string:

```sql
CREATE ROLE multica LOGIN PASSWORD '<from Secrets Manager>';
GRANT multica TO <master_user>;  -- PostgreSQL 16+: lets the master create a database owned by multica
CREATE DATABASE multica OWNER multica;
REVOKE ALL ON DATABASE multica FROM PUBLIC;
```

**Backups and protection.**

- **Automated backups:** set the retention explicitly; the CLI and API default is 1 day and the maximum is 35. Automated backups give point-in-time restore.
- **Deletion protection:** set it explicitly in Terraform, with a final snapshot on delete.
- **AWS Backup:** a plan with continuous backup and a cross-Region copy adds a second line of defense. A cross-Region copy of a continuous backup becomes a snapshot, without point-in-time restore.

**Insight and logs.**

- **Database Insights:** Performance Insights reached end of life on 31 July 2026; its replacement is CloudWatch Database Insights. The Standard mode keeps 7 days at no cost. Advanced adds per-query statistics and lock analysis, but not execution plans for RDS for PostgreSQL. AWS's own pages disagree on the default mode, so set it explicitly ([Database Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Database-Insights.html)).
- **Logs:** export the PostgreSQL log to CloudWatch Logs, with `log_min_duration_statement` set in a custom parameter group to catch slow queries.

## Encryption and secrets

**KMS keys.** Use four symmetric customer-managed keys, each with automatic rotation on its default yearly schedule:

| Key | Protects | Used by |
| --- | --- | --- |
| `multica-data-keys` | the data keys that seal agent secrets | backend: `kms:Decrypt`; key service: `kms:GenerateDataKeyWithoutPlaintext` |
| `multica-rds` | database storage and snapshots | RDS |
| `multica-s3` | the attachments bucket (SSE-KMS with an S3 Bucket Key) | backend, through S3 only |
| `multica-secrets` | the Secrets Manager secrets | External Secrets, through Secrets Manager only |

Each key costs $1 a month. Its first and second rotations each add $1 a month; later rotations are free. Requests cost $0.03 per 10,000 ([KMS pricing](https://aws.amazon.com/kms/pricing/)). Deleting a key takes a waiting period of 7 to 30 days, and losing a key loses its data. Deny `kms:ScheduleKeyDeletion` to everyone except a break-glass role.

**Agent secret encryption.** This is Multica's own envelope encryption for the agent environment variables, launch arguments and MCP configs users enter ([docs/agent-secret-encryption.md](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/docs/agent-secret-encryption.md)).

- **Data keys:** 256-bit keys live in the database table `data_encryption_key`, wrapped by `multica-data-keys`.
- **Unwrapping:** every backend pod unwraps them at start with `kms:Decrypt` and keeps them in memory only. It seals new values with AES-256-GCM under the newest key.
- **New keys:** the backend checks the table for new keys every hour (`MULTICA_DATA_KEY_RELOAD_INTERVAL`).
- **Who adds keys:** the backend never adds keys. A separate key service does: here, a Kubernetes Job in the `multica` namespace, started by an operator or on a schedule. It runs as the service account `multica-key-service` with its own IAM role, from a small image with the AWS CLI and `psql`. It connects as the database role `multica_keys`, which may only `SELECT` and `INSERT` on that table; the connection string is the secret `multica/prod/key-service`.
- **Append-only:** rows can never be updated or deleted; a trigger enforces it.

Both KMS permissions are bound to the encryption context Multica uses, so neither role can use the key for anything else:

```json
[
  {"Sid": "BackendUnwrapsDataKeys", "Effect": "Allow",
   "Principal": {"AWS": "arn:aws:iam::<account>:role/multica-backend"},
   "Action": "kms:Decrypt", "Resource": "*",
   "Condition": {"StringEquals": {"kms:EncryptionContext:multica:purpose": "data-encryption-key"}}},
  {"Sid": "KeyServiceWrapsDataKeys", "Effect": "Allow",
   "Principal": {"AWS": "arn:aws:iam::<account>:role/multica-key-service"},
   "Action": "kms:GenerateDataKeyWithoutPlaintext", "Resource": "*",
   "Condition": {"StringEquals": {"kms:EncryptionContext:multica:purpose": "data-encryption-key"}}}
]
```

Turning it on follows the upstream procedure:

1. **Configure.** Deploy with `MULTICA_DATA_KEY_KMS_KEY_ID` set to the key ARN. With the table still empty, Multica keeps writing plaintext and logs a warning.
2. **Give the key service its database role.** Once the first deployment has created the table, run as the master user:

```sql
CREATE ROLE multica_keys LOGIN PASSWORD '<from Secrets Manager>';
GRANT CONNECT ON DATABASE multica TO multica_keys;
GRANT USAGE ON SCHEMA public TO multica_keys;
GRANT SELECT, INSERT ON data_encryption_key TO multica_keys;
```

3. **Add the first key, checked.** The key service wraps a fresh key. Before it inserts the row, a second pod checks that the backend's own role can unwrap it, as upstream requires: a row is permanent, and one the backend cannot unwrap is skipped and logged on every poll. The check runs as the service account `multica-backend` with the key service's labels, so the key service's network policy applies. It prints only the key's ARN, never the plaintext. The wrapped key is safe to pass between the pods: only KMS can open it.

```bash
# Key service (service account multica-key-service): wrap a fresh key.
aws kms generate-data-key-without-plaintext \
  --key-id "$KMS_KEY_ARN" --key-spec AES_256 \
  --encryption-context multica:purpose=data-encryption-key,multica:key_id=1 \
  --query CiphertextBlob --output text > key-1.b64

# Check (service account multica-backend): must succeed before the insert.
base64 -d key-1.b64 > key-1.bin
aws kms decrypt --key-id "$KMS_KEY_ARN" \
  --ciphertext-blob fileb://key-1.bin \
  --encryption-context multica:purpose=data-encryption-key,multica:key_id=1 \
  --query KeyId --output text

# Key service: insert the row.
psql "$KEY_SERVICE_DATABASE_URL" -c \
  "INSERT INTO data_encryption_key (id, wrapped_key) VALUES (1, decode('$(cat key-1.b64)', 'base64'))"
```

4. **Wait for every pod.** Each backend pod must log `data keys loaded` with `latest_key_id` 1. That happens within an hour, or at once after a restart.
5. **Seal existing values.** Run `./agent_secrets encrypt` in a backend pod, then `./agent_secrets status`; every `*_plaintext` count must be 0.

After that:

- **Rotation:** the key service adds a key with the next id, for example monthly. Old values stay readable under their own key.
- **Suspected exposure:** add a new key, confirm every pod loaded it, then run `./agent_secrets reencrypt`.
- **A hard dependency:** once a key is in the table, the backend refuses to start without working KMS access. A broken key policy or a disabled key takes Multica down.
- **Region-level recovery:** the wrapped keys only open with a key in us-east-1. If you need to restore in another region, create `multica-data-keys` as a multi-Region key from the start and replicate it there. Multica pins one key ARN that every stored data key must open under, so moving to a different key later is a migration, not a setting change. A replica is billed as its own key.

**Secrets Manager and External Secrets.** One secret, `multica/prod/app`, holds what the backend needs as a JSON object:

- `DATABASE_URL`
- `JWT_SECRET`
- `SMTP_USERNAME` and `SMTP_PASSWORD`
- `REDIS_URL`
- `MULTICA_SLACK_SECRET_KEY`: a base64-encoded 32-byte key (`openssl rand -base64 32`) that encrypts the Slack tokens Multica stores. Without it the Slack integration is off. Replacing or losing it makes every connected Slack app unreadable; to rotate it, deploy the old key as `MULTICA_SLACK_SECRET_KEY_PREVIOUS` and re-seal the stored rows with upstream's `rekey_secrets` command.

It is encrypted with `multica-secrets`, as is `multica/prod/key-service`, the key service's connection string. RDS keeps the master password in its own managed secret. Each of these three secrets costs $0.40 a month.

A `ClusterSecretStore` for Secrets Manager authenticates through the External Secrets controller's Pod Identity, so it needs no credentials. An `ExternalSecret` in the `multica` namespace turns the secret into the Kubernetes Secret the chart reads (`existingSecret`); its manifest is under [Deploying Multica](#deploying-multica). The backend reads the Secret as environment variables at start, so after changing a value, let External Secrets sync it and then restart the backend.

## Ingress: load balancer, TLS, WAF and DNS

**One hostname.** Users reach the web UI and the API on a single hostname, for example `multica.example.com`. The frontend proxies the API paths (`/api`, `/auth`, `/mcp`, the OAuth endpoints) to the backend itself. WebSocket connections go straight to the backend, as in upstream's own reverse-proxy layout: `/ws` and `/ws/*` for browsers, and `/api/daemon/ws` for agent daemons. That keeps long-lived connections off the frontend pods. With one origin, cookies need no `COOKIE_DOMAIN` and CORS allows only that origin. The chart's own Ingress assumes a second hostname for the API, so turn it off (`ingress.enabled: false`). Live document co-editing (collab) stays off here; turning it on needs a route for `/collab` as well.

**Terraform owns the ALB.** Terraform creates the load balancer, listeners, certificate, WAF association and DNS record. Inside the cluster, the AWS Load Balancer Controller only keeps the target groups filled with pod IPs, through two `TargetGroupBinding` objects. The controller could build the ALB from Ingress objects instead, but this split has three advantages:

- The ALB's lifecycle is separate from the application's.
- Terraform can reference the ALB directly.
- The controller needs no WAF, ACM or Shield access, which in a VPC without internet would need more endpoints.

| Part | Setting |
| --- | --- |
| Scheme | internet-facing in the public subnets, or internal in the private subnets (an open decision) |
| HTTPS listener | port 443, ACM certificate validated through Route 53, security policy `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` |
| HTTP listener | port 80, redirect to 443 |
| Rule | paths `/ws`, `/ws/*` and `/api/daemon/ws` → backend target group; default action → frontend target group |
| Frontend target group | IP targets on port 3000, health check `GET /login` expecting 200 |
| Backend target group | IP targets on port 8080, health check `GET /health` expecting 200 |
| Idle timeout | 120 seconds |

Notes on these settings:

- **TLS policy:** the one above is AWS's recommendation. It offers TLS 1.3 and 1.2, with hybrid post-quantum key exchange on TLS 1.3. The API and Terraform default is still `ELBSecurityPolicy-2016-08`, so set it explicitly ([ALB security policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)).
- **Idle timeout:** Multica pings each WebSocket every 54 seconds. That keeps connections just inside the ALB's 60-second default, so 120 seconds adds headroom. ALBs support WebSockets natively.
- **Rolling updates:** label the `multica` namespace with `elbv2.k8s.aws/pod-readiness-gate-inject: enabled`. A new frontend pod then counts as ready only once the ALB sees it healthy. The controller adds that gate only when a pod is created, so the label and the TargetGroupBindings must exist before the chart's pods ([pod readiness gate](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/pod_readiness_gate/)).

The bindings, one per Service:

```yaml
apiVersion: elbv2.k8s.aws/v1beta1
kind: TargetGroupBinding
metadata:
  name: multica-backend
  namespace: multica
spec:
  serviceRef: {name: multica-backend, port: 8080}
  targetGroupARN: arn:aws:elasticloadbalancing:us-east-1:<account>:targetgroup/multica-backend/<id>
  targetType: ip
```

The frontend binding is the same, with `multica-frontend` on port 3000. The security group rule from `alb` to `nodes` is in Terraform, so the bindings need no `networking` section.

**Client addresses.** Multica limits login-code requests to 5 per minute per client address. Behind the ALB and the frontend's proxy, the backend sees a pod's address unless told which proxies to trust. Multica's own configuration notes warn that the whole deployment then shares one bucket: five login codes a minute, for everyone. Set both of these to the VPC range (`10.40.0.0/16` in the examples):

- `RATE_LIMIT_TRUSTED_PROXIES`, for the login limiter.
- `MULTICA_TRUSTED_PROXIES`, for the webhook limiter.

The backend then takes the client from `X-Forwarded-For`, which the ALB appends.

**WAF.** Associate a regional web ACL with the ALB. Run every rule in Count mode during the pilot, review the WAF logs, then switch to Block.

- **`AWSManagedRulesCommonRuleSet`, with `SizeRestrictions_BODY` overridden to Count.** That rule blocks every request body over 8 KB ([baseline rule groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html)). Multica accepts uploads up to 100 MiB, and long issue descriptions exceed 8 KB too, so leaving it on breaks the product. The other rules then inspect only the first 8 KB of each body.
- **`AWSManagedRulesKnownBadInputsRuleSet`** and **`AWSManagedRulesAmazonIpReputationList`.**
- **A rate-based rule per client IP,** as a backstop to Multica's own limits.

In us-east-1 a web ACL costs $5 a month, each rule $1 a month, and requests $0.60 per million (AWS Price List, December 2026). This design therefore costs $9 a month plus requests. From 1 February 2027, AWS WAF instead bills $0.01 an hour per protected resource, about $7.30 a month for this ALB, plus the same $0.60 per million requests; the web ACL and rule fees go away ([WAF pricing](https://aws.amazon.com/waf/pricing/)).

**DNS.** In Terraform, create a Route 53 alias record from `multica.example.com` to the ALB, along with the ACM validation records.

**Internal or internet-facing.** An internal ALB is reachable only over the VPN or a zero-trust access service. That includes the desktop app and the agent daemons on laptops, which then need the VPN to sync. An internet-facing ALB works from anywhere, and the WAF, the company-only access list (`ACCESS_ALLOWED_EMAILS`, under Security and privacy) and short-lived login codes carry the protection. Its public IPv4 addresses cost $0.005 an hour each, about $11 a month for one per AZ. You can also narrow the `alb` security group to known address ranges.

## Attachments: S3

The chart's default is a volume for uploads that only one pod can mount. That rules out a second backend replica, so attachments go to S3 instead (`backend.uploads.persistence.enabled: false`).

**The bucket.**

- **Name:** for example `multica-attachments-<account>`, in us-east-1.
- **Access:** keep all four Block Public Access settings on, and set Object Ownership to bucket owner enforced, which disables ACLs.
- **Encryption:** SSE-KMS with `multica-s3` and an S3 Bucket Key, which cuts the KMS requests.
- **Versioning:** on, with a lifecycle rule that expires noncurrent versions after a recovery window you choose. Multica deletes objects when attachments or workspaces are purged; versioning keeps them recoverable for that window.
- **Bucket policy:**
  - Deny requests without TLS (`aws:SecureTransport` false).
  - Deny requests that do not come through the VPC's S3 endpoint (`aws:SourceVpce`), except from the administrator and backup roles.

**Multica's settings:**

- `S3_BUCKET`: the bucket name only.
- `S3_REGION`: `us-east-1`.
- `ATTACHMENT_DOWNLOAD_MODE`: `proxy`.
- No `AWS_ACCESS_KEY_ID`: the SDK picks up the Pod Identity credentials ([Multica: file storage](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md#file-storage-optional)).

**Why `proxy`.**

- **Uploads:** they already travel browser → frontend → backend → S3.
- **Downloads:** in `proxy` mode the backend streams them back too. The bucket therefore never has to be reachable from outside the VPC: no presigned S3 links, no CDN.
- **Avatars:** on a private bucket, Multica serves them through `/api/avatars/…` in the same mode.
- **The cost:** download traffic passes through the backend pods and the ALB. For a task tracker whose largest file is 100 MiB, that is modest.

**Alternative: CloudFront signed URLs.** Use these if downloads become heavy or users are spread worldwide: set `ATTACHMENT_DOWNLOAD_MODE=cloudfront` and put a CloudFront distribution in front of the bucket.

- **Origin access:** use Origin Access Control (OAC). It works with SSE-KMS once the key policy lets CloudFront decrypt ([restricting S3 access](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)).
- **Signing:** sign with a trusted key group rather than the legacy CloudFront key pairs, which need the AWS root user.
- **Multica's settings:** `CLOUDFRONT_DOMAIN`, `CLOUDFRONT_KEY_PAIR_ID` (the key group's public key ID) and `CLOUDFRONT_PRIVATE_KEY` (in Secrets Manager).
- **Trade-off:** files then leave through a public CDN under links valid for 30 minutes (`ATTACHMENT_DOWNLOAD_URL_TTL`). Weigh that against an internal-only deployment.

**Backend permissions.** Multica writes, reads and deletes objects. When it purges a workspace or deletes an account, it also lists the objects under that prefix first. Its role therefore gets:

- `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*`; `s3:DeleteObject` also covers Multica's batch deletes.
- `s3:ListBucket` on `arn:aws:s3:::<bucket>`. Without it, purges fail and leave objects behind, and S3 answers a request for a missing object with 403 instead of 404.
- `kms:GenerateDataKey` and `kms:Decrypt` on `multica-s3`, conditioned on `kms:ViaService` = `s3.us-east-1.amazonaws.com`.

**Cost.** S3 Standard costs $0.023 per GB-month for the first 50 TB in us-east-1.

## Realtime fan-out: ElastiCache for Valkey

**Why it is needed.** Each backend pod pushes live updates to the browsers connected to it. With two or more pods, the pods relay events to each other through Redis or Valkey (`REDIS_URL`). Without it, users on different pods miss each other's updates until they reload. The same connection also keeps these shared across replicas:

- the login rate limits;
- the invitation limits.

Once `REDIS_URL` is set, Multica's login endpoints fail closed with 503 while Valkey is unreachable. That makes Valkey a dependency of signing in.

**The choice: ElastiCache Serverless for Valkey.**

- **Encryption in transit** is always on.
- **Cluster mode** is the only mode. Multica supports it with `REDIS_CLUSTER_MODE=true` and its default sharded relay mode.
- **Access control** goes through RBAC users; serverless caches have no AUTH token. Multica signs in as a user with a password, carried in `REDIS_URL` ([in-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html), [RBAC](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html)).
- **Ports:** the cache serves 6379, and 6380 for reads from replicas. AWS advises opening both, because many clients connect to 6380 even when they do not read from replicas ([cache setup](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/set-up.html)).

Multica's settings:

```text
REDIS_URL=rediss://<user>:<password>@<cache-endpoint>:6379/0   # in Secrets Manager
REDIS_CLUSTER_MODE=true
```

If the RBAC user's access string blocks the `CLIENT` command, also set `REDIS_DISABLE_CLIENT_NAME=true`.

**Cost.** Serverless Valkey bills at least 100 MB of storage, about $6.13 a month at $0.084 per GB-hour, plus $0.0023 per million ECPUs. At this scale that is far cheaper than a node-based cluster.

## Email: Amazon SES

Multica signs users in with one-time codes sent by email. Without a mail provider, the production build writes every code into the backend log (`[DEV] Verification code for <email>: <code>`), which is no way to run a company tool. Multica can send through Resend's API or through any SMTP server; SMTP wins when `SMTP_HOST` is set. SES's SMTP interface fits this design: it has a VPC endpoint, so mail leaves through AWS without an internet route from the cluster.

**1. Sending domain.**

- **Subdomain:** create a domain identity in SES for a dedicated subdomain, for example `notify.example.com`. Its sending reputation then stays separate from the company's main mail.
- **DKIM:** turn on Easy DKIM with 2048-bit keys. SES gives three CNAME records for Route 53.
- **Custom MAIL FROM:** use `bounce.notify.example.com`. It needs exactly one MX record, `10 feedback-smtp.us-east-1.amazonses.com`, and a TXT record, `"v=spf1 include:amazonses.com ~all"` ([MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html)).
- **DMARC:** publish a TXT record at `_dmarc.notify.example.com`, starting with `v=DMARC1; p=none; rua=mailto:<report address>`. Move to `quarantine` and then `reject` once the reports are clean, as AWS recommends ([DMARC](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)). Easy DKIM aligns DKIM; the custom MAIL FROM with relaxed alignment aligns SPF.

**2. Production access, requested first.** A new account's SES is in a sandbox for each region separately ([production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)):

- **Sandbox limits:** mail goes only to verified addresses, at most 200 messages in 24 hours and one per second.
- **How to request:** use the console's account dashboard, or `aws sesv2 put-account-details --production-access-enabled --mail-type TRANSACTIONAL --website-url …`.
- **Lead time:** AWS answers within 96 hours.

Until then, verify the pilot users' addresses individually.

**3. Configuration set.** Create a configuration set `multica` and make it the identity's default, so Multica needs no special header.

- **TLS policy:** set it to Require, so SES never hands a login code to a receiving server over an unencrypted connection.
- **Event destination:** send bounces, complaints, rejects and delivery delays to SNS or CloudWatch, with an alarm. The account-level suppression list is on by default and stops repeat sends to addresses that hard-bounced or complained ([suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html)).

**4. SMTP credentials.** SES SMTP needs credentials derived from an IAM user's long-term access key. Temporary credentials, and so roles and Pod Identity, cannot be used ([SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)).

Create a user `ses-smtp-multica` whose only permission is sending from that one address:

```json
{"Effect": "Allow", "Action": "ses:SendRawEmail",
 "Resource": ["arn:aws:ses:us-east-1:<account>:identity/notify.example.com",
              "arn:aws:ses:us-east-1:<account>:configuration-set/multica"],
 "Condition": {"StringEquals": {"ses:FromAddress": "noreply@notify.example.com"}}}
```

The SMTP username is the access key ID; the SMTP password is derived from the secret key for the region. Store both in `multica/prod/app`.

- **Rotation:** IAM allows two access keys per user. Create the second key, derive its password, update the secret, restart the backend, then delete the old key. This is our procedure; SES's own guide suggests replacing the user.
- **Alternative:** SES Mail Manager's authenticated SMTP ingress endpoint, which AWS now calls the recommended SMTP option. It uses a password or a Secrets Manager secret instead of an IAM user. It offers STARTTLS on ports 25 and 587 only, and has its own VPC endpoint. One authenticated endpoint is included at no charge; its per-message pricing was not checked for this document. Evaluate it if company policy forbids long-lived IAM keys.

**5. Network.** The interface endpoint `com.amazonaws.us-east-1.email-smtp`, with private DNS, keeps SMTP inside the VPC. Its security group allows 465 from the nodes ([SES VPC endpoints](https://docs.aws.amazon.com/ses/latest/dg/send-email-set-up-vpc-endpoints.html)). SES accepts only TLS 1.2 and 1.3.

**6. Multica's settings.**

```text
SMTP_HOST=email-smtp.us-east-1.amazonaws.com
SMTP_PORT=465                          # implicit TLS; Multica turns it on for port 465
SMTP_FROM_EMAIL=noreply@notify.example.com
SMTP_USERNAME=<from Secrets Manager>
SMTP_PASSWORD=<from Secrets Manager>
```

Port 465 encrypts from the first byte, so there is no STARTTLS step that could be stripped. At start the backend logs `EmailService: SMTP relay email-smtp.us-east-1.amazonaws.com:465 (implicit-tls)`. After the first login, the log should no longer contain verification codes.

**Cost.** $0.10 per 1,000 emails at the à la carte rate. Accounts and regions with no SES use since 1 June 2025 start on the Essentials plan instead, at $0.16 per 1,000 from 21 July 2026, and can switch ([SES pricing](https://aws.amazon.com/ses/pricing/)).

## Deploying Multica

**Images and chart in ECR.** For each fork release, the release pipeline copies these into the account's ECR with the same tags, keeping both architectures (`crane copy`, or `skopeo copy --all`):

- the backend and web images (`ghcr.io/paswolf/multica-backend`, `multica-web`);
- the Helm chart (`oci://ghcr.io/paswolf/charts/multica`);
- the Load Balancer Controller and External Secrets images, and the key service's image (the AWS CLI and psql).

Turn on tag immutability and image scanning for the repositories. This design needs fork release v0.15.0-paswolf.3 or later: from that release on, the published chart carries the fork's images and privacy defaults itself, and image tags follow the chart version. Pointing the repositories at ECR is therefore all the chart needs. With an older chart, also pass the fork's `deploy/helm/multica/values-paswolf.yaml` as a values file; otherwise upstream's defaults apply, which leave telemetry, the VCS integration and the theme store on.

**Chart values** (`values-prod.yaml`):

```yaml
images:
  backend:  {repository: <account>.dkr.ecr.us-east-1.amazonaws.com/multica-backend}
  frontend: {repository: <account>.dkr.ecr.us-east-1.amazonaws.com/multica-web}
existingSecret: multica-secrets
postgres:
  external: {enabled: true}          # no in-cluster database
ingress:
  enabled: false                     # Terraform owns the ALB
backend:
  replicas: 2
  uploads:
    persistence: {enabled: false}    # attachments in S3
  serviceAccount: {create: true, name: multica-backend}   # Pod Identity
  extraCACerts: {configMap: rds-ca}  # RDS CA bundle
  config:
    appUrl: https://multica.example.com
    frontendOrigin: https://multica.example.com
    corsAllowedOrigins: https://multica.example.com
    allowSignup: false
    allowedEmailDomains: example.com        # colleagues may sign up
    accessAllowedEmails: "*@example.com"    # nobody else, invited or not
    resendFromEmail: noreply@notify.example.com
    googleRedirectUri: ""
    localUploadBaseUrl: ""
    s3Bucket: multica-attachments-<account>
    s3Region: us-east-1
  affinity:
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            topologyKey: topology.kubernetes.io/zone
            labelSelector: {matchLabels: {app.kubernetes.io/component: backend}}
frontend:
  replicas: 2
  # same anti-affinity, with component: frontend
```

**Settings the chart has no values for.** The chart reads extra environment only from `existingSecret`. The `ExternalSecret` therefore merges the secret values from Secrets Manager with the plain settings, which stay readable in Git:

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: {name: multica-secrets, namespace: multica}
spec:
  refreshInterval: 1h
  secretStoreRef: {kind: ClusterSecretStore, name: aws-secrets-manager}
  target:
    name: multica-secrets
    template:
      mergePolicy: Merge
      data:
        AWS_REGION: us-east-1
        MULTICA_DATA_KEY_KMS_KEY_ID: arn:aws:kms:us-east-1:<account>:key/<id>
        RATE_LIMIT_TRUSTED_PROXIES: 10.40.0.0/16
        MULTICA_TRUSTED_PROXIES: 10.40.0.0/16
        REDIS_CLUSTER_MODE: "true"
        ATTACHMENT_DOWNLOAD_MODE: proxy
        SMTP_HOST: email-smtp.us-east-1.amazonaws.com
        SMTP_PORT: "465"
        SMTP_FROM_EMAIL: noreply@notify.example.com
  dataFrom:
    - extract: {key: multica/prod/app}   # DATABASE_URL, JWT_SECRET, SMTP_*, REDIS_URL, MULTICA_SLACK_SECRET_KEY
```

The store it refers to is a `ClusterSecretStore` named `aws-secrets-manager` with `provider.aws` (service `SecretsManager`, region `us-east-1`) and no `auth` section. That way it uses the controller's Pod Identity.

**Other manifests**, kept in Git beside the values:

- the two TargetGroupBindings;
- the `rds-ca` ConfigMap;
- a PodDisruptionBudget for each of the backend and frontend (`minAvailable: 1`; the chart has none), so node upgrades never drain both pods at once;
- the key service: its service account, its Job, and an `ExternalSecret` for `multica/prod/key-service`;
- from the platform administrators: the namespace with its readiness-gate label, and the network policies.

Terraform creates the Pod Identity associations for `multica/multica-backend` and `multica/multica-key-service`.

**Delivery.** A CI runner that can reach the private API endpoint runs `helm upgrade --install multica oci://<account>.dkr.ecr.us-east-1.amazonaws.com/charts/multica --version <chart version> -n multica -f values-prod.yaml` and applies the manifests above. A central Argo CD outside this VPC works as well; one inside this cluster could not reach Git.

One caveat with Argo CD: the chart's restart-on-secret-change annotation reads the live Secret with Helm's `lookup`. That works under `helm upgrade` but not under Argo CD, so restart the backend after secret changes there.

**Upgrades.** Each Multica release follows the same five steps:

1. Read the fork's changelog.
2. Copy the images and chart to ECR.
3. Take a manual RDS snapshot.
4. Run `helm upgrade` with the new chart version.
5. Smoke-test.

What the upgrade does to the running service:

- **The backend goes down briefly.** The chart hard-codes the `Recreate` strategy, so every backend pod stops; the new pods run the database migrations, then serve. Expect the outage to last as long as the migrations plus start-up; schedule upgrades accordingly.
- **The frontend stays up.** It rolls over without an outage.
- **Rollback is a restore.** Migrations are one-way in practice: an older release is not guaranteed to run on a newer schema. Rolling back past a migration means restoring the snapshot or using point-in-time restore.
- **Rolling backend upgrades would need a fork patch.** Making the strategy configurable is a small chart patch, but it would only be safe if every migration kept the previous release working, which upstream does not promise.

**Smoke test after every deployment:**

- `GET /readyz` returns `{"status":"ok","checks":{"db":"ok","migrations":"ok"}}`.
- A login code arrives by email, and the backend log contains no `[DEV] Verification code`.
- Two browsers see each other's changes live. That proves Valkey only when their WebSockets reach different backend pods, so try several browser sessions.
- An attachment uploads and downloads.
- An agent daemon connects with the setup command from the UI.
- The backend log confirms the privacy defaults (`self-host telemetry disabled`, `analytics disabled`, `theme store: turned off`) and, once encryption is on, `data keys loaded`.

## Operations: monitoring, backup and recovery

**Health checks.** The backend serves three health endpoints ([Multica: health check](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md#health-check)):

- `/health` answers liveness.
- `/readyz`, with `/healthz` as an alias, also checks the database and that migrations are complete.

The chart already uses `/healthz` for the start-up and readiness probes and `/health` for liveness. The ALB checks `/health` and the frontend's `/login`.

**Logs.** All of these go to CloudWatch Logs, each log group with an explicit retention period; CloudWatch keeps logs forever by default:

- container logs, through the add-on;
- the EKS `audit` and `authenticator` logs;
- the PostgreSQL log;
- WAF logs, in a log group whose name starts with `aws-waf-logs-`;
- VPC Flow Logs;
- SES bounce and complaint events.

**Metrics.** Multica can serve Prometheus metrics on a separate listener (`METRICS_ADDR`, off by default; the public port never serves them). Turn it on only if a Prometheus scrapes the cluster, and allow that scraper in the backend's network policy.

**Alarms.**

| Signal | Metric | Alarm when |
| --- | --- | --- |
| Pods behind the ALB | `HealthyHostCount` per target group | below 1 |
| Errors | `HTTPCode_Target_5XX_Count`, `HTTPCode_ELB_5XX_Count` | above the normal rate for 5 minutes |
| Database | `CPUUtilization`, `FreeStorageSpace`, `FreeableMemory`, `DatabaseConnections` | near capacity |
| Mail reputation | SES `Reputation.BounceRate`, `Reputation.ComplaintRate` | rising, well before SES's review thresholds |
| Mail delivery | the configuration set's bounce, reject and delay events | any reject |

**Backups.**

| Data | Protection | Notes |
| --- | --- | --- |
| Database | RDS automated backups with point-in-time restore; AWS Backup with a copy to a second region | Point-in-time restore usually reaches the last five minutes |
| Attachments | S3 versioning; optionally replication to the second region | Deleted objects stay recoverable for the noncurrent-version window |
| Agent-secret data keys | inside the database, wrapped by KMS | Useless without `multica-data-keys`; see the multi-Region note under Encryption |
| Configuration | Terraform, chart values and manifests in Git; secrets in Secrets Manager | Secrets Manager can replicate secrets to the second region |

**Restore drill.** Each quarter, restore the latest snapshot to a scratch instance and point a throwaway backend at it. `./agent_secrets status` shows the sealed values per key, and the backend's start-up proves KMS access: it refuses to start if no data key unwraps, and logs `data keys loaded` when they do.

**Failure scenarios.**

| Failure | Effect | Recovery |
| --- | --- | --- |
| A node or an Availability Zone | Pods in other zones keep serving; RDS fails over in typically 60 to 120 seconds | Automatic; pgx reconnects |
| The Slack firewall's zone, its firewall endpoint or its NAT gateway | Slack messages wait; the rest of Multica keeps working | Automatic when it returns; each Slack app reconnects |
| Valkey unavailable | Login requests fail with 503; live updates stop crossing pods | Automatic when Valkey returns |
| KMS key disabled or its policy broken | Backend pods refuse to start once data keys exist; RDS becomes inaccessible after 2 hours | Re-enable the key or fix the policy |
| A release that misbehaves | Depends on the release | Restore the snapshot taken before the upgrade |
| The whole region | Multica is down | Restore the copied backup, the S3 replica and the key replica in the second region, and build the cluster there from Terraform; plan for hours, not minutes |

## Security and privacy

**Nothing leaves on its own, except to Slack.** The VPC's only way out is the firewall, which passes HTTPS to Slack and nothing else. On top of that, the fork's published chart turns off everything upstream Multica would send out:

- self-host telemetry (`DO_NOT_TRACK=1`);
- product analytics (`ANALYTICS_DISABLED=true`);
- the VCS integration;
- the community theme store.

From release v0.15.0-paswolf.3 on, its release recipe refuses to publish a chart that lacks any of these. The server-side LLM assist stays inert until someone configures a key.

**What goes to Slack.** Messages addressed to a Multica bot, the agent's replies and progress, and files exchanged in those conversations. When someone @-mentions the bot in a thread, Multica reads the thread's recent messages from Slack as context. Each agent gets its own Slack app, created from the manifest in Multica's Slack guide in the company's Slack workspace; its tokens are stored encrypted with `MULTICA_SLACK_SECRET_KEY`. A Slack user must first link their Slack account to their Multica account through a link to Multica's own address, so only people who can reach Multica can use the bot, and every message is checked against their workspace membership.

**But the agents run elsewhere.** Users connect Multica to AI coding tools through a daemon on their own machines. The issues, comments and repository context those agents work on go to whichever AI provider the user's tool is set up with. The server never calls those providers. Deciding which providers and accounts are approved, and which repositories may be connected, is a policy decision that belongs next to this design.

**Identity.**

- **Sign-in methods:** users sign in with an emailed code or, if the backend can reach Google, with a Google account. Multica has no SAML or generic OIDC, so the company identity provider is not in the loop.
- **Who gets in:** only company addresses, enforced by `ACCESS_ALLOWED_EMAILS=*@example.com`. `ALLOWED_EMAIL_DOMAINS` alone is not enough: a pending invitation lets any address sign up regardless. `ACCESS_ALLOWED_EMAILS` also blocks existing and invited accounts outside the list, including their access tokens ([.env.example](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/.env.example)). During the pilot it lists the pilot team instead. `DISABLE_WORKSPACE_CREATION` or `WORKSPACE_CREATION_ALLOWED_EMAILS` limit who may create workspaces.
- **Leavers:** a former employee who loses their mailbox cannot request new codes, but what they already hold keeps working. Sessions renew themselves while in use (30 days by default, `AUTH_TOKEN_TTL`), and personal access tokens and daemon tokens stay valid. Removing leavers from their Multica workspaces belongs in the offboarding checklist.

**Encryption.**

|  | In transit | At rest |
| --- | --- | --- |
| Browser to ALB | TLS 1.3 or 1.2, hybrid post-quantum key exchange on 1.3 |  |
| ALB to pods | plain HTTP inside the VPC |  |
| Database | TLS, server certificate verified (`verify-full`) | KMS key `multica-rds` |
| Valkey | TLS (always on for serverless) | ElastiCache encryption |
| Mail to SES | implicit TLS on 465; onward delivery only over TLS (configuration set) |  |
| Attachments | through the backend, HTTPS to S3 | SSE-KMS, `multica-s3` |
| Agent secrets |  | AES-256-GCM under KMS-wrapped data keys, on top of the database encryption |
| Kubernetes Secrets, node disks |  | EKS envelope encryption; EBS encryption |

The one plaintext hop is ALB to pod inside the private subnets. The chart has no option for TLS on the pods themselves.

**AWS credentials.**

- **One static key:** the only long-lived AWS key is the SES SMTP user's, which may send from one address and do nothing else. Every other AWS call uses short-lived Pod Identity credentials.
- **Bound KMS permissions:** both roles on the agent-secret key are tied to Multica's encryption context.
- **No borrowed node role:** with an IMDS hop limit of 1, pods cannot use the node's role.
- **Audit trail:** CloudTrail records every KMS call, so each use of the agent-secret key is attributable.

**Kubernetes.**

- **API access:** the API endpoint is private and access goes through access entries. Audit logs are on.
- **Network policies:** they limit each pod to the connections it needs.
- **Container restrictions:** the chart's backend container drops all Linux capabilities, forbids privilege escalation and uses the runtime's default seccomp profile. The chart sets none of this for the frontend; adding it is a small chart patch in the fork.
- **Service account tokens:** the chart does not mount the Kubernetes API token into the backend. Pod Identity uses a separate projected token, which the pilot should confirm works with that setting. The frontend runs under the namespace's `default` service account, so set `automountServiceAccountToken: false` on that account.
- **Running as root:** the backend image runs as root (its Dockerfile sets no user); the frontend runs as an unprivileged user. Running the backend as non-root through `backend.securityContext` is a follow-up to test.

**Supply chain.**

- **Pinned images:** a deployment uses only images copied into ECR, pinned by the release tag, with ECR scanning on.
- **Tracking upstream:** the fork tracks upstream Multica as a documented patch series rebased onto each release.
- **Where images are built:** today a maintainer builds and publishes the fork's images from a workstation. For production, move that build into CI so each image has a traceable build record.

## Sizing and cost

**Starting size.**

- **Compute:** two backend pods and two frontend pods, with the chart's default requests and limits (1 CPU and 1 GiB per pod at most), on three m8g.large nodes.
- **Database:** db.m8g.large with 100 GiB.
- **Cache:** serverless Valkey.

That is generous for one company's task tracker. Watch the database's CPU and memory and the pods' usage during the pilot before changing anything. The backend scales out by adding replicas, which Valkey and S3 already support.

**Monthly baseline** (us-east-1, on-demand, 730 hours). Prices come from the AWS Price List published 3 to 11 December 2026 and AWS's on-demand EC2 price data, read on 12 December 2026, and from the Network Firewall pricing page, read on 13 December 2026.

| Item | Rate | Per month |
| --- | --- | --- |
| EKS control plane, standard support | $0.10 an hour | $73.00 |
| Nodes: 3 × m8g.large | $0.08976 an hour each | $196.57 |
| RDS db.m8g.large, Multi-AZ instance | $0.336 an hour | $245.28 |
| RDS storage: 100 GiB gp3, Multi-AZ | $0.23 per GB-month | $23.00 |
| ALB, assuming 1 LCU | $0.0225 an hour + $0.008 per LCU-hour | $22.27 |
| WAF: web ACL and 4 rules, until 31 January 2027 | $5 + 4 × $1; $0.60 per million requests | $9.00 + requests |
| Interface endpoints: 13 in 3 AZs | $0.01 an hour each; $0.01 per GB | $284.70 + data |
| ElastiCache Serverless for Valkey | 100 MB minimum at $0.084 per GB-hour; $0.0023 per million ECPUs | $6.13 + ECPUs |
| KMS: 4 keys | $1 per key, rising to $3 after the second yearly rotation | $4.00 |
| Secrets Manager: 3 secrets | $0.40 per secret | $1.20 |
| Network Firewall endpoint for Slack, 1 AZ | $0.395 an hour; $0.065 per GB | $288.35 + data |
| NAT gateway for Slack | hourly and processing charges waived with the firewall; public IPv4 $0.005 an hour | $3.65 |
| **Total** |  | **$1,157** |

**Not included, because each depends on usage:**

- CloudWatch Logs ingestion and storage;
- node root volumes;
- data transfer;
- S3 storage, at $0.023 per GB-month;
- firewall inspection, at $0.065 per GB of Slack traffic;
- SES, at $0.10 to $0.16 per 1,000 emails, depending on the pricing plan;
- backup storage beyond what RDS includes;
- the Route 53 hosted zone;
- Database Insights Advanced, if chosen;
- public IPv4 addresses, if the ALB is internet-facing: about $11 a month.

**Where the money goes.** Four lines make up 90% of the baseline: the firewall endpoint ($288), the VPC endpoints ($285), the database ($268 with storage) and the nodes ($197).

- **Firewall:** the price of Slack. Central egress the network team already runs would avoid it (see [Network](#network)).
- **Endpoints:** the price of keeping AWS traffic off the internet. NAT gateways in every zone would cost $110 instead, with their public IPv4 addresses, plus $0.045 per GB. But AWS traffic would then depend on the firewall, which would need an endpoint in every zone and AWS's domains on its allowlist.
- **Nodes and database:** both fall with commitments, through a Compute Savings Plan for the nodes and Reserved Instances for the database. Price those after the pilot has shown the real size.

## Lean variant

Most of the $1,157 buys three things: surviving the loss of a zone without anyone stepping in, AWS traffic that never crosses the internet, and outbound connections filtered at a firewall. A task tracker can start without them. The lean variant drops them and keeps every protection Multica itself relies on:

- the private database, reached over verified TLS;
- agent secrets sealed under KMS;
- login codes through SES;
- attachments in a private bucket;
- the WAF and the company-only access list;
- the fork's privacy defaults.

It costs about **$245 a month**.

**What changes.** Everything not in this table stays as described above.

| Part | Full design | Lean variant |
| --- | --- | --- |
| Availability Zones | three | two, the minimum for EKS, the ALB and an RDS subnet group |
| Nodes | three m8g.large | two t4g.medium (2 vCPU, 4 GiB, burstable), one per zone |
| Multica | two backend and two frontend pods | one of each |
| Realtime fan-out | ElastiCache Serverless for Valkey | none: with one backend pod, Multica relays events in memory |
| Database | db.m8g.large, Multi-AZ, 100 GiB | db.t4g.medium (2 vCPU, 4 GiB, burstable), Single-AZ, 20 GiB |
| Route to AWS | 13 interface endpoints | one NAT gateway; S3 still through the free gateway endpoint |
| Outbound filter | Network Firewall, passing only Slack | Route 53 Resolver DNS Firewall, answering only for listed names |

**One backend pod, no Valkey.** Leave `REDIS_URL` and `REDIS_CLUSTER_MODE` out of the secret and the `ExternalSecret`. The backend then logs `realtime: REDIS_URL is unset — using in-memory hub (single-node mode)` and keeps the login rate limits in memory; Slack's connection lease stays in the database either way. Make these changes as well:

- **Chart values:** `backend.replicas: 1` and `frontend.replicas: 1`, without the anti-affinity.
- **PodDisruptionBudgets:** leave them out. With one pod, `minAvailable: 1` would block every node drain.
- **Backend network policy:** it loses the Valkey ports 6379 and 6380.

A second backend pod later needs Valkey back first.

**Nodes.** Two t4g.medium hold Multica's two pods and the add-ons; the VPC CNI allows 17 pods on each. T4g instances run in Unlimited mode by default, so sustained CPU above their baseline is billed as surplus credits. If the nodes stay busy, m8g.large, the full design's type, costs $65.52 a month each.

**Database.**

- **Size:** db.t4g.medium in one zone, with storage autoscaling from 20 GiB. RDS runs db.t4g instances in Unlimited mode, so bursts beyond the baseline cost extra. Watch `CPUUtilization` and `CPUCreditBalance`. If the CPU stays high, db.m8g.large in one zone costs $75.19 a month more.
- **Unchanged:** backups, point-in-time restore, encryption, TLS and deletion protection.
- **The trade:** if its zone fails, the database is down until the zone returns. The alternative is a manual restore of the latest point in time into the other zone, followed by pointing `DATABASE_URL` at the new instance's endpoint. Maintenance that needs a restart also takes the database offline in its weekly window, which a Multi-AZ instance shortens to a failover.

**Network.** Use two zones, each with a public subnet (for the NAT gateway, and for the ALB if it is internet-facing), a private app subnet and a private data subnet. One NAT gateway sits in the public subnet of the database's zone, the primary zone, and both app subnets route to it.

- **Gateway endpoint.** The S3 gateway endpoint stays, so ECR's image layers and the attachments skip the NAT gateway's per-GB charge.
- **The rest of AWS.** Everything that used an interface endpoint now reaches AWS's public endpoints through the NAT gateway, over TLS as before: ECR, EKS, EC2, STS, Pod Identity, Elastic Load Balancing, Secrets Manager, KMS, CloudWatch, and SES SMTP on port 465.
- **Images.** Keep copying every image into ECR, because the allowlist below names no other registry.
- **Security groups.** The `endpoints` and `valkey` groups go away.

**Filtering outbound traffic by name.** With a NAT gateway, every pod and node has a path out. The network policies still keep the backend to ports 443 and 465. Route 53 Resolver DNS Firewall narrows the path by name: the VPC's resolver answers only for listed domains and returns NXDOMAIN for everything else. One rule group, associated with the VPC:

| Priority | Domain list | Action |
| --- | --- | --- |
| 100 | the allowlist below | ALLOW, with `FirewallDomainRedirectionAction` set to `TRUST_REDIRECTION_DOMAIN` |
| 200 | `*` | BLOCK with NXDOMAIN; ALERT during the pilot |

| Allowlist | Why |
| --- | --- |
| `amazonaws.com`, `*.amazonaws.com` | AWS's service endpoints and the database's own name |
| `*.api.aws` | EKS Pod Identity (`eks-auth.us-east-1.api.aws`) |
| `ec2.internal`, `*.ec2.internal` | the instances' own names in us-east-1 |
| `slack.com`, `*.slack.com` | the Slack integration |

How the rule group behaves:

- **Rule order.** DNS Firewall evaluates the rules by priority, lowest first. The catch-all `*` rule is what turns the list into an allowlist.
- **CNAME chains.** By default, DNS Firewall checks every name in a CNAME chain against the list. Trusting the redirection on the allow rule spares listing the CDN names that Slack's and AWS's records point to ([rule settings](https://docs.aws.amazon.com/Route53/latest/APIReference/API_route53resolver_FirewallRule.html)).
- **Failure mode.** Leave `FirewallFailOpen` disabled, the default: a query DNS Firewall cannot evaluate is refused.
- **Protection against removal.** Turn on mutation protection for the association, so nobody removes it by accident.
- **Pilot.** Run the catch-all as ALERT, with Resolver query logging to CloudWatch Logs. Add what is legitimately missing, then switch the catch-all to BLOCK.

**What the name filter stops, and what it does not.**

- **It stops lookups.** Every name not on the list fails to resolve: telemetry or update checks a future release might add, and data smuggled out in lookups of a foreign domain.
- **It does not stop connections to a bare address.** A program that connects to a hard-coded IP address on port 443 never asks the resolver. The full design's firewall refuses such connections; this filter never sees them.
- **It does not narrow AWS.** The list must name all of `amazonaws.com`, because AWS traffic now leaves through the NAT gateway. That includes other accounts' S3 buckets and services in other regions. An S3 gateway endpoint policy that allows only the attachments bucket and ECR's layer bucket closes this for S3 in us-east-1.

**Failures that change.**

| Failure | Effect | Recovery |
| --- | --- | --- |
| The backend pod | The API stops and live connections drop. Kubernetes restarts a crashed pod at once; if its node fails, it moves the pod after about five minutes | Automatic |
| The second zone | Its node's pods move to the node in the primary zone | Automatic, after about five minutes |
| The primary zone | Multica is down: it holds the database and the NAT gateway | Wait for the zone, or restore the database into the other zone, update `DATABASE_URL`, and move the NAT gateway with Terraform; plan for an hour or more |

**Monthly baseline** (us-east-1, on-demand, 730 hours). Rates that also appear under Sizing and cost come from there. The new lines come from the AWS Price List and AWS's on-demand EC2 price data, published 10 and 11 December 2026 and read on 13 December 2026.

| Item | Rate | Per month |
| --- | --- | --- |
| EKS control plane, standard support | $0.10 an hour | $73.00 |
| Nodes: 2 × t4g.medium | $0.0336 an hour each | $49.06 |
| RDS db.t4g.medium, Single-AZ instance | $0.065 an hour | $47.45 |
| RDS storage: 20 GiB gp3, Single-AZ | $0.115 per GB-month | $2.30 |
| ALB, assuming 1 LCU | $0.0225 an hour + $0.008 per LCU-hour | $22.27 |
| WAF: web ACL and 4 rules, until 31 January 2027 | $5 + 4 × $1; $0.60 per million requests | $9.00 + requests |
| NAT gateway, with its public IPv4 address | $0.045 + $0.005 an hour; $0.045 per GB | $36.50 + data |
| KMS: 4 keys | $1 per key, rising to $3 after the second yearly rotation | $4.00 |
| Secrets Manager: 3 secrets | $0.40 per secret | $1.20 |
| Route 53 Resolver DNS Firewall | $0.0005 per listed domain; $0.60 per million queries | under $0.01 + queries |
| **Total** |  | **$245** |

The usage-based charges listed under Sizing and cost still apply, except those of the endpoints and the firewall. In their place, the NAT gateway charges $0.045 per GB for AWS traffic other than S3, and the query logs add to CloudWatch Logs.

**Adding back.** Each row can be added on its own:

| Addition | What it buys | Per month |
| --- | --- | --- |
| Multi-AZ database (db.t4g.medium, 20 GiB) | failover in typically 60 to 120 seconds instead of a manual restore; shorter maintenance | +$49.02 |
| A second NAT gateway, in the second zone | AWS, mail and Slack keep working when either zone fails | +$36.50 |
| A second backend pod and ElastiCache Serverless for Valkey | the API stays up when one pod or node fails | +$6.13 |
| db.m8g.large instead of db.t4g.medium | steady CPU without burst charges | +$75.19 |
| The full design's network: interface endpoints in both zones and the Slack firewall, which waives the NAT gateway's hourly charge | AWS traffic off the internet; outbound connections filtered, not just lookups | +$445.30 |

With the first two rows, at about $330, losing either zone costs minutes rather than a restore. That is where the lean variant should go once Multica is something people cannot work without.

**Rollout.** The steps under [Rollout plan and open decisions](#rollout-plan-and-open-decisions) apply with these differences:

- **Foundations:** build two zones. Create the NAT gateway and the S3 gateway endpoint, but no interface endpoints, no Network Firewall and no firewall NAT gateway. Add the DNS Firewall rule group with the catch-all on ALERT, and Resolver query logging.
- **Data services:** RDS on db.t4g.medium in one zone; no ElastiCache.
- **Multica:** chart values with one replica each and no Redis settings.
- **Pilot:** review the query logs, then switch the catch-all to BLOCK. Confirm that a lookup of an unlisted name from a backend pod returns NXDOMAIN, and that a Slack DM still gets an answer.

## Rollout plan and open decisions

**Order of work.** Each step only starts once the previous one is in place:

1. **Decide and start the long lead items.** Settle the open decisions below. Make sure fork release v0.15.0-paswolf.3 or later is published. Create the SES domain identity and request production access at once; AWS takes up to 96 hours to answer.
2. **Foundations (Terraform).** Build the following:
   - the VPC, subnets, VPC endpoints and Flow Logs;
   - the Network Firewall with its Slack rule group and logs, the NAT gateway, and the routes between them;
   - the KMS keys;
   - the Route 53 records and the ACM certificate;
   - the ALB with its target groups and listeners, and the WAF web ACL with its rules in Count mode;
   - the SES configuration set and SMTP user;
   - the ECR repositories.
3. **Data services.** Create these:
   - RDS, with the `multica` role and database;
   - ElastiCache Serverless for Valkey;
   - the S3 bucket;
   - the Secrets Manager secrets.
4. **Cluster.** Set up the following:
   - the EKS cluster, the node group and the add-ons;
   - the Load Balancer Controller and External Secrets;
   - the Pod Identity associations;
   - the `multica` namespace with its readiness-gate label, and the network policies.
5. **Multica.**
   - Copy the images and chart to ECR.
   - Apply the TargetGroupBindings and the `ExternalSecret` before the chart, so the first pods get their readiness gates.
   - Deploy the chart and run the smoke test.
6. **Hardening before users.**
   - Turn on agent-secret encryption: create the key service's database role, add the first data key with the backend-role check, run `encrypt`, then `status`.
   - Set up the alarms and run a first restore drill.
7. **Pilot.** Limit access to one team with `ACCESS_ALLOWED_EMAILS`. Then review the WAF logs and switch the rules to Block, check sizing, and widen `ACCESS_ALLOWED_EMAILS` to `*@example.com`.
8. **Slack.** If the company's Slack workspace requires admin approval for apps, get it for the pilot agents' apps. Create one Slack app per agent from the manifest in Multica's Slack guide, and connect it under the agent's **Messaging** section.

**To confirm in the pilot.** Each of these is marked untested earlier in this document:

- Pod Identity credentials work with the chart's `automountServiceAccountToken: false`.
- Whether the VPC CNI add-on accepts the strict network-policy mode.
- The backend runs as a non-root user.
- No WAF false positives with the size rule overridden.
- A Slack app connects and answers a DM through the firewall, and a request from a backend pod to any other site is refused and appears in the firewall's logs.

**Open decisions.**

| Decision | Recommendation | Alternative |
| --- | --- | --- |
| Full design or lean variant | The [lean variant](#lean-variant), about $245 a month; add the Multi-AZ database and a second NAT gateway, about $330, once teams depend on Multica | The full design, about $1,157, for AWS traffic off the internet and outbound connections filtered at a firewall |
| Region | us-east-1 | Any region with an SES SMTP endpoint |
| Who can reach Multica | Internal ALB, if every user and daemon is on the VPN | Internet-facing ALB with WAF and the company-only access list |
| Egress | VPC endpoints for AWS; Network Firewall with a Slack-only allowlist and a NAT gateway, in one AZ | The company's central inspected egress, if there is one; or the firewall in every AZ, for a Slack path that survives a zone failure |
| Chat integration | Slack, one Slack app per agent | Other platforms need their own domains on the allowlist |
| Database | RDS Multi-AZ DB instance | Multi-AZ DB cluster or Aurora, for faster failover |
| Sign-in | Email codes through SES | Google sign-in (needs Google's domains on the allowlist); Multica offers no SAML or OIDC |
| Region-level recovery | Backup copies in a second region and a multi-Region key for agent secrets | A warm standby in the second region (not designed here) |
| SMTP credentials | A scoped IAM user for SES SMTP | SES Mail Manager's authenticated SMTP endpoint |
| Attachment downloads | Streamed by the backend (`proxy`) | CloudFront signed URLs |
| AI providers for agents | A company policy on which providers and accounts are allowed | — |

## References

All AWS pages were read on 12 December 2026.

**Multica (paswolf fork, tag v0.15.0-paswolf.3)**

- [Advanced self-hosting guide](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md)
- [Agent secret encryption](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/docs/agent-secret-encryption.md)
- [Environment reference (.env.example)](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/.env.example)
- [Helm chart](https://github.com/paswolf/multica/tree/v0.15.0-paswolf.3/deploy/helm/multica)

**Amazon EKS**

- [Kubernetes versions and support](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html) and [EKS pricing](https://aws.amazon.com/eks/pricing/)
- [Private clusters with limited internet access](https://docs.aws.amazon.com/eks/latest/userguide/private-clusters.html)
- [Cluster endpoint access](https://docs.aws.amazon.com/eks/latest/userguide/cluster-endpoint.html), [access entries](https://docs.aws.amazon.com/eks/latest/userguide/grant-k8s-access.html), [access policy permissions](https://docs.aws.amazon.com/eks/latest/userguide/access-policy-permissions.html) and [EKS quotas](https://docs.aws.amazon.com/general/latest/gr/eks.html)
- [Envelope encryption](https://docs.aws.amazon.com/eks/latest/userguide/envelope-encryption.html) and [control-plane logs](https://docs.aws.amazon.com/eks/latest/userguide/control-plane-logs.html)
- [Pod Identity](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html) and [minimum SDK versions](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-minimum-sdk.html)
- [VPC CNI network policies](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html), [the Pod Identity egress rule](https://docs.aws.amazon.com/eks/latest/userguide/agents-network-policies.html) and [strict mode (re:Post)](https://repost.aws/articles/ARq5x53--OSPihwF3Y8C50wg/troubleshooting-kubernetes-network-policies-enforcing-policies-in-amazon-eks)
- [EKS Auto Mode](https://docs.aws.amazon.com/eks/latest/userguide/automode.html)
- [CloudWatch Observability add-on](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/install-CloudWatch-Observability-EKS-addon.html) and [CloudWatch interface endpoints](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-interface-VPC.html)
- [AWS Load Balancer Controller](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/) (release 3.7.1) and [pod readiness gates](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/pod_readiness_gate/)
- [External Secrets Operator: AWS access](https://external-secrets.io/latest/provider/aws-access/)

**Networking and edge**

- [PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/), [VPC pricing](https://aws.amazon.com/vpc/pricing/) and [AWS services with PrivateLink](https://docs.aws.amazon.com/vpc/latest/privatelink/aws-services-privatelink-support.html)
- [ECR pull-through cache](https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache.html)
- [Network Firewall domain lists](https://docs.aws.amazon.com/network-firewall/latest/developerguide/stateful-rule-groups-domain-names.html)
- [ALB security policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html) and [ALB attributes](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html)
- [AWS WAF baseline managed rule groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html) and [WAF pricing](https://aws.amazon.com/waf/pricing/)

**Data**

- [RDS for PostgreSQL release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html) and [extensions](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-extensions.html)
- [Trusted extensions](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.FeatureSupport.Extensions.html)
- [RDS SSL/TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) and [rds.force\_ssl](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)
- [RDS Proxy pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html)
- [Multi-AZ instance failover](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html) and [Multi-AZ DB cluster limitations](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts.Limitations.html)
- [RDS encryption](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.Encryption.html) and [backup retention](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html)
- [RDS-managed master passwords](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html) and [AWS Backup feature availability](https://docs.aws.amazon.com/aws-backup/latest/devguide/backup-feature-availability.html)
- [CloudWatch Database Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Database-Insights.html)
- [ElastiCache deployment options](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/WhatIs.deployment.html), [RBAC](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html) and [cache setup and ports](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/set-up.html)
- [CloudFront: restricting S3 access](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html) and [trusted signers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-trusted-signers.html)

**Keys and secrets**

- [KMS key rotation](https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html), [deleting keys](https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html) and [KMS pricing](https://aws.amazon.com/kms/pricing/)

**Amazon SES**

- [SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html) and [Mail Manager SMTP](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials-mail-manager.html)
- [SES endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html) and [VPC endpoints](https://docs.aws.amazon.com/ses/latest/dg/send-email-set-up-vpc-endpoints.html)
- [Easy DKIM](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html), [custom MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html) and [DMARC](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)
- [Production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), [suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html) and [event destinations](https://docs.aws.amazon.com/ses/latest/dg/event-destinations-manage.html)
- [SES pricing](https://aws.amazon.com/ses/pricing/)

**Prices**

- AWS Price List Bulk API for us-east-1 (`pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<service>/current/us-east-1/index.json`), published 3 to 11 December 2026.
- AWS's on-demand EC2 price data for US East (N. Virginia), read on 12 December 2026.
