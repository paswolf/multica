# Multica on Amazon ECS with Zscaler ZPA: production deployment design

_Design proposal, 12 December 2026. It follows [PRODUCTION_EKS.md](PRODUCTION_EKS.md), the same design on Amazon EKS, section by section._

## Summary

Multica runs on Amazon ECS with AWS Fargate in one region, across three Availability Zones, and every user reaches it through Zscaler Private Access (ZPA). The workloads are the paswolf fork's two images, run as two ECS services: a Next.js frontend and a Go backend. All state lives in managed services:

- Amazon RDS for PostgreSQL 17 (Multi-AZ) holds the data.
- Amazon S3 holds attachments.
- ElastiCache Serverless for Valkey carries realtime fan-out between backend tasks.
- Amazon SES sends the login codes.
- AWS KMS encrypts the secrets that users give their agents.

The design rests on six choices:

- **Private by construction.** Multica has no public endpoint and no public DNS name. An internal ALB serves one hostname, and two ZPA App Connectors in the VPC are the only way in. TLS runs end to end from the browser to the ALB.
- **No general route out for Multica.** The tasks and databases reach AWS only through VPC endpoints. The backend's one way out is HTTPS to Slack, for Multica's Slack integration: AWS Network Firewall passes only Slack's domains, then one of the App Connectors' NAT gateways. Otherwise the NAT gateways serve only the App Connectors' tunnels to the ZPA cloud. The fork's privacy defaults (telemetry, product analytics, VCS integration and theme store off) are set in the task definition, and the pipeline refuses a deployment without them.
- **No servers to run for Multica.** Fargate runs the tasks on Graviton; there are no nodes, no Kubernetes version upgrades and no cluster add-ons. ECS reads secrets from Secrets Manager itself, and task roles give AWS access.
- **Direct database connections.** There is no RDS Proxy or PgBouncer in front of the database: Multica holds session-level advisory locks for migrations and background jobs, which a transaction pooler breaks and RDS Proxy pins.
- **Encrypted agent secrets.** Multica's built-in envelope encryption seals agent environment variables and MCP configs with data keys that a KMS key wraps.
- **Login codes by email, behind company sign-in.** ZPA admits only people the company identity provider has authenticated; Multica then sends its own login code from a DKIM-signed company subdomain through SES.

The fixed baseline is about **$1,142 a month** in us-east-1 at on-demand prices, before logs, data transfer and storage growth; $337 of it is the AWS side of ZPA and $256 the Slack path (see Sizing and cost). AWS and Zscaler facts and prices were checked on 12 December 2026, Network Firewall's on 13 December 2026.

A lean variant (see Lean variant) costs about **$465 a month**, $337 of it still ZPA's AWS side. It runs one task per service and a single-AZ database. AWS and Slack traffic leaves through the App Connectors' NAT gateways, filtered by name with Route 53 Resolver DNS Firewall instead of a firewall. It keeps the ZPA path and Multica's own protections. It gives up two things: surviving the loss of the database's zone without a manual restore, and filtering connections rather than just lookups. For about $514, a Multi-AZ database brings back the first.

Four things to know before approving:

- **Upgrades cause a short outage.** Each upgrade stops the backend completely before the new release starts, so service is interrupted briefly while migrations run; a failed upgrade leaves the backend down until someone acts. Migrations are one-way: rolling back a release means restoring a snapshot.
- **Agents need a ZPA path.** Users run the Multica daemon and their AI coding tools on their own machines, and each daemon must reach Multica through ZPA. Laptops with Client Connector work; build servers and cloud development hosts need Zscaler's Cloud or Branch Connector. Issue content reaches whichever AI provider those tools use, which is a policy question outside this design.
- **Multica sees App Connectors, not people.** Its login rate limits count per connector and are raised to match; ALB and WAF logs show connector addresses, so ZPA's logs tell who connected.
- **SES needs lead time.** Leaving the SES sandbox takes up to 96 hours for a first answer, so request production access first.

The decisions still open are listed under Rollout plan and open decisions.

## ECS compared with the EKS design

This document follows the companion EKS design section by section. Two things change: the platform (ECS with Fargate instead of EKS) and the access path (ZPA instead of an internal or internet-facing ALB reached directly). The database, cache, attachments, email and encryption designs carry over almost unchanged.

| Concern | EKS design | This design |
| --- | --- | --- |
| Orchestration | EKS control plane ($73 a month) and a managed node group of three m8g.large | ECS cluster (no charge) and Fargate tasks; no nodes, add-ons or Kubernetes upgrades |
| Packaging | the fork's Helm chart, which embeds the privacy defaults | Terraform task definitions; the privacy settings are set explicitly and checked by the pipeline |
| Secrets | External Secrets Operator syncs Secrets Manager into Kubernetes Secrets | ECS injects them from Secrets Manager when a task starts |
| AWS permissions | EKS Pod Identity | task roles and execution roles |
| Isolation between workloads | network policies plus security groups | a security group on every task |
| Load balancer targets | AWS Load Balancer Controller registers pod IPs | ECS registers task IPs itself |
| Backend deployments | the chart's `Recreate` strategy | scale to zero, wait for the tasks to stop, then deploy; minimum 0%, maximum 100% |
| Key service | a Kubernetes Job | a one-off ECS task |
| Shell into a container | `kubectl exec` | ECS Exec |
| Operator and CI access | private Kubernetes API, through VPN, Transit Gateway or a runner in the VPC | the regional AWS API with IAM; no network path needed |
| User access | ALB internal or internet-facing, an open decision | internal ALB, reachable only through ZPA |
| Egress | VPC endpoints for AWS; Slack through Network Firewall and its own NAT gateway | VPC endpoints for AWS; Slack through Network Firewall and an App Connector NAT gateway; otherwise NAT only for the App Connectors |
| Monthly baseline | $1,157 | $1,142, of which $337 is ZPA's AWS side |
| Lean variant | $245 | $465, of which $337 is ZPA's AWS side |

**What ECS gives up.**

- **No Helm chart.** The fork publishes and tests a chart, not task definitions. Each fork release must be checked for new or changed settings by reading its changelog; the chart's embedded defaults and its release-time guard do not apply here.
- **Fewer building blocks.** There is no equivalent of Kubernetes Jobs, CronJobs or operators. EventBridge Scheduler can start ECS tasks on a schedule if Multica ever needs one.
- **Less portable.** Task definitions, ECS Exec and the ECS deployment model are AWS-specific; a Kubernetes setup moves more easily between clouds.

## Architecture

![Multica on ECS with ZPA: request path and AWS services](assets/production/ecs-architecture.png)

_The diagram predates the Slack path: it does not show the Network Firewall endpoint described under Network._

Every request enters through Zscaler. Client Connector carries it to the ZPA cloud, which hands it to an App Connector inside the VPC; the connector opens the connection to the internal ALB. The App Connectors' tunnels, and the backend's Slack traffic after the firewall, are the only traffic through the NAT gateways. The tasks reach AWS only through the VPC endpoints, and only the backend talks to the database and Valkey.

## Network

**Region.** This design assumes us-east-1 (N. Virginia). The SES SMTP VPC endpoint does not support use1-az2, use1-az3 or use1-az5, and Fargate offers no ARM64 in use1-az3, so build the VPC in use1-az1, use1-az4 and use1-az6. These are AZ IDs; each account maps them to its own AZ names.

**VPC.** Take one VPC from the company's IP address plan, sized at least /16, that does not overlap the corporate network. Use three Availability Zones. The app and data tiers span all three; the public and connector tiers are needed only in the two zones that hold App Connectors, and the firewall tier in one of them:

| Tier | Size per AZ (example) | Holds | Default route |
| --- | --- | --- | --- |
| Public | /28 | NAT gateways only | internet gateway |
| Connector | /26 | the ZPA App Connectors | the NAT gateway in the same AZ |
| Firewall | /28, one connector zone | the Network Firewall endpoint | the NAT gateway in the same AZ |
| Private app | /20 | the internal ALB, the ECS tasks and the interface endpoints | the firewall endpoint, which passes only Slack |
| Private data | /24 | RDS and ElastiCache | none |

Every Fargate task gets its own address in the app tier. The connector tier stays separate so that security groups, route tables and Multica's trusted-proxy list can tell App Connectors apart from everything else.

**Two kinds of egress.** App Connectors must reach the ZPA cloud on the internet, so their subnets route to NAT gateways. The backend reaches Slack through the firewall and then one of those NAT gateways. Nothing else leaves: the ECS tasks, the ALB and the databases reach AWS only through VPC endpoints, and only the backend's security group has a rule to the internet.

- Tasks pull images from ECR (`ecr.api`, `ecr.dkr`, with the layers served from S3 through the gateway endpoint). Fargate needs both ECR endpoints and the S3 gateway endpoint from platform version 1.4.0 on ([ECR endpoints](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html)).
- The `awslogs` driver writes to CloudWatch Logs (`logs`).
- ECS reads the secrets from Secrets Manager (`secretsmanager`) when a task starts.
- The backend calls KMS (`kms`) and S3, and sends mail through SES (`email-smtp`).
- ECS Exec uses `ssmmessages`.

Fargate tasks need no ECS endpoints of their own ([ECS endpoints](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/vpc-endpoints.html)). Turn on private DNS for every interface endpoint so the normal AWS hostnames resolve to it. That makes 7 interface endpoints in 3 AZs: at $0.01 per endpoint per AZ per hour, $153 a month, plus $0.01 per GB processed ([PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/)). The S3 gateway endpoint is free. If the network team already runs shared endpoints in a central VPC, use those instead.

Running the tasks without general egress has these consequences:

- **Every image must already be in ECR,** copied by the release pipeline.
- **If you set an S3 gateway endpoint policy, it must allow ECR's layer bucket** (`prod-us-east-1-starport-layer-bucket`) next to the attachments bucket.
- **Some optional features stay off because they need the internet:** Google sign-in (the backend verifies the login with Google), the server-side LLM assist and the chat-platform integrations other than Slack. Turning any of them on means adding its domains to the firewall's allowlist.

**NAT gateways.** Two, one in each connector zone, so a zone failure takes out at most one App Connector. Each costs $0.045 an hour plus $0.005 for its public IPv4 address, $36.50 a month, $73 for both, plus $0.045 per GB processed ([VPC pricing](https://aws.amazon.com/vpc/pricing/)). Every byte between users and Multica passes them, because the App Connectors carry it to and from the ZPA cloud. The NAT gateways charge for processing both directions, and what users download also counts as data transfer out of AWS. One of them also carries the backend's Slack traffic, below.

**Egress for Slack.** Multica's Slack integration connects out to Slack over Socket Mode, so Slack needs no inbound path and no public Request URL. The backend needs HTTPS to `slack.com` (the Web API) and to its subdomains: the Socket Mode WebSockets (`wss-primary.slack.com`, `wss-backup.slack.com`) and file transfers (`files.slack.com`). Slack publishes no fixed address ranges for these, so the filter has to work on names, which security groups cannot do.

- **Route.** The private app subnets' default route points at the firewall endpoint in the firewall subnet, in one of the two connector zones. The firewall subnet routes to the NAT gateway of that zone, and that zone's public subnet routes the app subnets' ranges back to the firewall endpoint, so both directions pass the firewall. The public subnets hold only NAT gateways, so that return route affects nothing else, and the App Connectors' own traffic never passes the firewall.
- **Rules.** One stateful domain-list rule group in allowlist mode, matching the TLS server name (SNI) and the HTTP Host header, lists `slack.com` and `.slack.com` (the leading dot covers every subdomain). Use strict rule order with a default action that drops established connections: the TLS handshake then reaches the rule group, and anything not on the list is refused. A default that drops every packet would stop connections before the server name is seen. A client can fake the server name; Network Firewall's resolved-IP validation (`AWS_ROUTE_53_RESOLVED_DOMAIN`) guards against that, but needs a Route 53 Resolver rule group ([Network Firewall domain lists](https://docs.aws.amazon.com/network-firewall/latest/developerguide/stateful-rule-groups-domain-names.html)).
- **Security groups.** Only `multica-backend` gets TCP 443 to the internet. The frontend and the key service tasks keep their endpoint-only rules, so the route alone gives them no way out.
- **One Availability Zone.** Slack is not on Multica's critical path. If the firewall's zone fails, Slack messages wait until it is back, and the rest of Multica keeps working. Tasks in the other zones cross zones to reach the endpoint. A firewall endpoint in each zone would triple the hourly charge.
- **AWS stays on the endpoints.** The allowlist names only Slack. Sending AWS traffic through the firewall instead would put AWS's service domains on the list and every image pull and S3 transfer under per-GB firewall charges.
- **Cost.** The firewall endpoint costs $0.395 an hour, $288 a month, plus $0.065 per GB inspected ([Network Firewall pricing](https://aws.amazon.com/network-firewall/pricing/)). The NAT gateway chained to it pays no hourly charge while the firewall runs, which saves $33 a month, and no processing charge for the Slack traffic; the App Connector's traffic through it is still charged per GB. Chat traffic is small, so the per-GB charges, the cross-zone transfer and the data transfer out stay minor next to the hourly charge.
- **Logs.** Send the firewall's alert and flow logs to CloudWatch Logs. A refused connection shows up there with the server name it asked for.
- **Several replicas.** Each Slack app holds one Socket Mode connection, on one backend task at a time: the backend takes a lease on it in the database, so two tasks never receive the same event twice.

If the company already filters server traffic to the internet centrally, for example through an inspection VPC, allowlist the Slack domains there instead of running a firewall in this VPC.

**Flow logs.** Turn on VPC Flow Logs for the VPC. With the firewall's logs, they show that only the connector subnets and, through the firewall, the backend's Slack connections reach the internet, and are the first place to look when a connection is refused.

## Access through Zscaler ZPA

Every client reaches Multica through Zscaler Private Access: browsers, the desktop app, the `multica` CLI and the agent daemons. Multica has no public endpoint at all.

**How a request travels.**

1. **Lookup.** On the user's device, Zscaler Client Connector answers the lookup for `multica.example.com` with a synthetic address, from 100.64.0.0/16 by default ([ZPA architecture](https://help.zscaler.com/zpa/understanding-zpa-cloud-architecture), [synthetic IP range](https://help.zscaler.com/zscaler-client-connector/configuring-zscaler-client-connector-synthetic-ip-range)). The name needs no public DNS record.
2. **ZPA cloud.** Client Connector carries the connection through an encrypted tunnel to the ZPA cloud. ZPA checks the access policy and picks one of the App Connectors serving the application segment.
3. **App Connector.** The App Connectors keep outbound tunnels to the ZPA cloud open, so nothing listens on the internet. The chosen connector resolves the name through the VPC's resolver, where the private hosted zone points it at the internal ALB. It then opens the TCP connection to the ALB from its own address.
4. **TLS.** TLS runs end to end, from the browser or daemon to the ALB. ZPA terminates it only with AppProtection, which is off by default and stays off here ([application segments](https://help.zscaler.com/zpa/configuring-application-segments)).

**App Connectors.**

| Setting | Value |
| --- | --- |
| Image | Zscaler's App Connector AMI from AWS Marketplace, based on RHEL 9, x86\_64 only |
| Count | two, in two Availability Zones, in an Auto Scaling group with minimum and desired 2. Zscaler asks for a pair per VPC across zones, sized N+1 ([AWS deployment guide](https://help.zscaler.com/zpa/connector-deployment-guide-amazon-web-services)) |
| Instance type | m5a.xlarge (4 vCPU, 16 GiB), Zscaler's recommendation for production; t3.xlarge for low traffic |
| Throughput | up to 500 Mbps per connector, far more than a task tracker needs |
| Disk | 80 GB gp3 |
| Metadata | IMDSv2 only |
| Enrollment | a provisioning key for a dedicated App Connector group, passed in the launch template's user data |

Operating notes:

- **Treat user data as sensitive.** The provisioning key is readable by anyone allowed to call `ec2:DescribeInstanceAttribute`, so grant that narrowly. Cap the key's enrollment count, with room for replacements: every instance the Auto Scaling group replaces enrolls anew.
- **Never copy an enrolled connector.** An image of an enrolled instance must not be launched again; replacement instances always start from Zscaler's AMI and enroll fresh.
- **Updates.** Zscaler updates the connector software weekly, in a window chosen per connector group, restarting one connector at a time ([software updates](https://help.zscaler.com/zpa/understanding-software-updates-private-access)). Patching the RHEL base is the company's job, through the NAT gateways.
- **No inbound access.** The connectors need no inbound rules. SSH (user `admin`, key pair only) is needed only for manual enrollment, so launch them without a key pair.

**Application segment.**

- **Name and ports:** the segment covers `multica.example.com` on TCP 443 and 80. It is bound to a server group that holds the new App Connector group.
- **Health reporting:** keep the default, On Access.
- **Double encryption and AppProtection:** both off. Zscaler discourages double encryption for HTTPS ([double encryption](https://help.zscaler.com/zpa/about-double-encryption)).
- **Bypass:** keep the default. The client forwarding policy must not bypass ZPA for this segment on the corporate network, because the ALB is reachable only through the App Connectors.
- **Idle timeouts:** Zscaler's pages disagree on the default idle timeout for TCP sessions, so assume 2 hours ([timeout policies](https://help.zscaler.com/zpa/configuring-timeout-policies)). Multica pings every WebSocket every 54 seconds, so its connections never sit idle long enough for ZPA or the ALB to close them. TCP keepalives from the connector are not needed.

**Access policy.** Allow the segment for the identity provider groups of Multica's users; during the pilot, for the pilot group only. ZPA through Client Connector requires SAML sign-in ([Client Connector](https://help.zscaler.com/zscaler-client-connector/what-is-zscaler-client-connector)). Add a device posture condition if the company uses one for other internal apps.

**Agent daemons on servers.** Users run their agent daemons where their code is. On laptops the daemon uses the same Client Connector as the browser.

- **No headless route:** Client Connector for Linux is documented for desktops, and its unattended enrollment option is not supported for ZPA ([Linux install options](https://help.zscaler.com/zscaler-client-connector/customizing-zscaler-client-connector-install-options-linux)). Build servers, cloud development machines and CI runners therefore have no documented route to Multica through Client Connector.
- **The alternative:** Zscaler's Cloud Connector, for workloads in a cloud, and Branch Connector, for data centers, extend ZPA to servers ([Cloud Connector](https://help.zscaler.com/cloud-branch-connector/what-zscaler-cloud-connector)). Whether the company licenses them is an open decision.
- **Clientless access does not fit either.** ZPA's Browser Access handles HTTP only, needs a public CNAME, and its support for WebSockets is not documented. Daemons cannot use it.

**What Multica sees: the App Connector, not the user.** ZPA passes no client address to the application; the App Connector opens the connection from its own address, and the ALB adds that address to `X-Forwarded-For`. That has three consequences:

- **Login rate limits count per App Connector, not per user.** Multica's defaults allow 5 code requests and 20 code checks per minute per address; behind two connectors, a busy morning would lock everyone out. The design raises them to 60 and 120 (`RATE_LIMIT_AUTH`, `RATE_LIMIT_AUTH_VERIFY`). The protections that matter for guessing stay per email address: at most 5 attempts per code, and a 15-minute lockout after 10 failures.
- **Trust only the app subnets.** Set `RATE_LIMIT_TRUSTED_PROXIES` and `MULTICA_TRUSTED_PROXIES` to the private app subnets, which hold the ALB and the frontend tasks, and never to the connector subnets. Multica takes the rightmost address in `X-Forwarded-For` that is not a trusted proxy: the App Connector's. If the connector subnets were trusted, Multica would read the next address to the left, which the client wrote itself, so any user could pick their own rate-limit key.
- **Logs show connectors.** On the HTTPS listener, the ALB's access logs and the WAF's logs record App Connector addresses; the API calls the frontend proxies arrive on port 8080 from the frontend tasks. Who did what comes from ZPA's logs, which record user, device and time, together with Multica's own records of accounts.

**Cost.** The ZPA licences are the company's existing contract and outside this estimate. On the AWS side:

- **Instances:** two m5a.xlarge at $0.172 an hour cost $251.12 a month. Zscaler's AMI is based on RHEL 9; if AWS bills it at the RHEL rate, $0.230 an hour, the pair costs $335.80, $85 more. The AMI's `UsageOperation` shows which rate applies.
- **Disks:** their two 80 GB volumes cost $12.80 at $0.08 per GB-month.
- **NAT gateways:** listed under Network.

If the company already runs App Connectors in an AWS network that can reach this VPC, reusing them saves most of this cost but couples Multica to that network. That choice is an open decision.

## Security groups

On Fargate each task has its own network interface and its own security groups ([Fargate networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)). They take the place of Kubernetes network policies. Rules between Multica's own parts name other groups, never address ranges.

| Group | Attached to | Inbound | Outbound |
| --- | --- | --- | --- |
| `multica-connector` | App Connectors | none | TCP 443 to the internet (the ZPA cloud); TCP 80 and 443 to the operating system's package repositories; TCP 443 and 80 to `multica-alb` |
| `multica-alb` | internal ALB | TCP 443 and 80 from `multica-connector`; TCP 8080 from `multica-web` | TCP 3000 to `multica-web`; TCP 8080 to `multica-backend` |
| `multica-web` | frontend tasks | TCP 3000 from `multica-alb` | TCP 8080 to `multica-alb`; TCP 443 to `multica-endpoints` and to the S3 prefix list |
| `multica-backend` | backend tasks | TCP 8080 from `multica-alb` | TCP 5432 to `multica-rds`; TCP 6379 and 6380 to `multica-valkey`; TCP 443 and 465 to `multica-endpoints`; TCP 443 to the S3 prefix list; TCP 443 to the internet, which the firewall limits to Slack |
| `multica-key-service` | key service and database admin tasks | none | TCP 5432 to `multica-rds`; TCP 443 to `multica-endpoints` and to the S3 prefix list |
| `multica-endpoints` | the interface endpoints | TCP 443 from the three task groups; TCP 465 from `multica-backend` | none |
| `multica-rds` | the database | TCP 5432 from `multica-backend` and `multica-key-service` | none |
| `multica-valkey` | the cache | TCP 6379 and 6380 from `multica-backend` | none |

Notes on these rules:

- **Each task fetches for itself.** On Fargate the image pull, the secrets and the log stream all use the task's own network interface. So even the frontend, which calls no AWS API, needs the outbound rules to the endpoints and to S3, where ECR keeps the image layers.
- **Connector egress.** Zscaler requires only outbound TCP 443 to the ZPA cloud, and accepts no inbound connections. UDP 443 is needed only for Zscaler Digital Experience; open it if the company uses that ([ZPA IP ranges and ports](https://config.zscaler.com/private.zscaler.com/zpa)). Zscaler publishes its address ranges and announces new ones 90 days ahead; limiting the rule to them is possible, but someone must then keep it current.
- **Slack.** Security groups cannot name domains, so the backend's rule to the internet is open on TCP 443; the firewall narrows it to Slack (see Network).
- **DNS and time** come from the VPC's resolver and from Amazon Time Sync, which security groups do not filter.
- **TLS inspection.** If the company's own egress inspection ever sits in the connectors' path, it must not intercept TLS to the ZPA cloud: the connectors pin certificates.

## ECS cluster and services

**Cluster.** One ECS cluster, `multica`, with Fargate as its only capacity. ECS charges nothing for orchestration; only the tasks' vCPU and memory are billed ([ECS pricing](https://aws.amazon.com/ecs/pricing/)). There are no nodes to patch and no add-ons to upgrade.

**Platform.** Fargate platform version 1.4.0 or later (use `LATEST`). This design needs it for pulling images through VPC endpoints, for single JSON keys from Secrets Manager and for ARM64. Tasks run on Graviton (`runtimePlatform.cpuArchitecture: ARM64`); the fork publishes its images for both architectures. Fargate does not offer ARM64 in use1-az3, which this design avoids anyway ([ARM64 on ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm64.html)).

**Services.**

| Service | Tasks | Size per task | Port | Deployment |
| --- | --- | --- | --- | --- |
| `multica-web` (frontend) | 2 | 0.5 vCPU, 1 GB | 3000 | rolling: minimum 100%, maximum 200%; circuit breaker with rollback |
| `multica-backend` | 2 | 1 vCPU, 2 GB | 8080 | stop, then start: minimum 0%, maximum 100%; circuit breaker without rollback |

The sizes follow the Helm chart's limits of 1 CPU and 1 GiB per pod; 2 GB is the smallest memory Fargate allows with 1 vCPU ([task sizes](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html)). ECS spreads each service's tasks across the Availability Zones of its subnets.

**Backend deployments stop before they start.** Migrations are one-way, so old and new backend versions must never run at the same time. The service uses a minimum of 0% and a maximum of 100%, so ECS stops the old tasks before it starts new ones. Whether it also waits until they have fully exited is not settled: AWS's pages disagree on whether stopping tasks count against the maximum ([deployment configuration](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DeploymentConfiguration.html), [service parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service_definition_parameters.html)). The release pipeline therefore removes the doubt: it notes the running backend tasks, scales the service to zero, waits until those tasks have stopped (`aws ecs wait tasks-stopped`), and only then deploys the new revision with two tasks. Together that reproduces the Helm chart's `Recreate` strategy.

- **Circuit breaker without rollback.** A deployment whose tasks keep failing stops in the state FAILED and launches nothing more. With rollback on, ECS would start the previous image against the migrated schema ([circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)). Because the old tasks are already gone, a failed backend deployment leaves no backend running: a full outage until an operator fixes forward or restores the snapshot. The deployment alarm under Operations is what calls someone. The frontend has no such risk and rolls back on its own.
- **Health check grace period.** A new backend task migrates before it listens, and ECS ignores failed load balancer health checks during the grace period. Start with 300 seconds and raise it before a release with long migrations.
- **No blue/green for the backend.** ECS's built-in blue/green, linear and canary deployments keep the old version running beside the new one, which one-way migrations rule out ([blue/green](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-blue-green.html)).

**Health checks.** ECS uses the ALB's health checks: after the grace period, it stops and replaces a task that fails them ([ECS and ALB](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html)).

**From the frontend to the backend.** The frontend proxies the API paths to `REMOTE_API_URL`, the internal ALB's listener on port 8080, which forwards to the backend's target group. It needs no further component, and the ALB's health checks decide which backend tasks receive requests.

The alternative is ECS Service Connect, which AWS recommends for calls between services ([interconnecting services](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/interconnecting-services.html)). It costs nothing extra, but it adds an Envoy proxy to every task, for which AWS recommends 256 more CPU units and 64 MiB. In a VPC without internet it also needs the `ecs-agent` endpoint, and AWS advises adding `ecs` and `ecs-telemetry` as well ([ECS endpoints](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/vpc-endpoints.html)). For two services, the listener is simpler.

**IAM roles.** Each task definition names two roles. The task role is what the code may do; the execution role is what ECS may fetch for the task, and the containers never see it ([execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html)).

| Role | Kind | May |
| --- | --- | --- |
| `multica-backend` | task | read, write, list and delete objects in the attachments bucket (details under Attachments); unwrap data keys with `multica-data-keys` (details under Encryption); open ECS Exec channels (`ssmmessages`) |
| `multica-backend-execution` | execution | pull images and write logs (`AmazonECSTaskExecutionRolePolicy`); `secretsmanager:GetSecretValue` on `multica/prod/app`; `kms:Decrypt` on `multica-secrets` |
| `multica-web-execution` | execution | pull images and write logs; the frontend calls no AWS API and gets no task role |
| `multica-key-service` | task | wrap new data keys with `multica-data-keys` |
| `multica-key-service-execution` | execution | pull images, write logs; read `multica/prod/key-service` and decrypt it with `multica-secrets` |
| `multica-db-admin` | task | open ECS Exec channels (`ssmmessages`) |
| `multica-db-admin-execution` | execution | pull images, write logs; read the RDS-managed master secret and decrypt it with `multica-secrets` |

The task roles trust `ecs-tasks.amazonaws.com`, limited with `aws:SourceAccount` and `aws:SourceArn` conditions to this account's ECS. The SDK finds the task role's credentials on its own; they arrive through `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` and rotate automatically ([task roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html)).

**ECS Exec.** It is the shell into a running container, for `agent_secrets`, diagnosis and administrative SQL, and it is turned on for the backend service and the database admin task only ([ECS Exec](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-exec.html)).

- **Needs:** the `ssmmessages` endpoint and the task role's `ssmmessages` permissions. AWS also recommends `initProcessEnabled`, which the task definition sets.
- **Who:** only an operator role may call `ecs:ExecuteCommand`, scoped with its `ecs:cluster` and `ecs:container-name` conditions.
- **Limits:** commands run as root, idle sessions end after 20 minutes, and a read-only root file system is not possible with ECS Exec.

**Operators and CI.** ECS is managed through the regional AWS API with IAM. Deployments need no VPN, private API endpoint or runner inside the VPC.

**Logs.** The `awslogs` driver writes each container's output to its own log group (`/multica/backend`, `/multica/web`, `/multica/key-service`) through the `logs` endpoint. Container Insights with enhanced observability adds per-task CPU and memory metrics, billed per metric; turn it on if the operations team will use it.

## Database: RDS for PostgreSQL

The database design is the same as for EKS: RDS for PostgreSQL 17 on a Multi-AZ DB instance, reached directly by the backend tasks. Only the delivery of the CA bundle differs.

**Engine.** Use RDS for PostgreSQL 17, the version Multica requires. Standard support for 17 on RDS runs until 28 February 2030 ([release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html)). Multica does not use pgvector; a stock engine is enough.

**Deployment option.** Use a Multi-AZ DB instance on db.m8g.large (2 vCPU, 8 GiB), at $0.336 an hour in us-east-1, or $245 a month.

| Option | Failover | Trade-offs |
| --- | --- | --- |
| **Multi-AZ DB instance** (recommended) | typically 60 to 120 seconds | Standby not readable; any instance class, including Graviton m8g; storage autoscaling; AWS Backup continuous backup and cross-Region copy |
| Multi-AZ DB cluster | typically under 35 seconds | Two readable standbys; only instance classes with local NVMe (m6gd, m8gd and similar, not m7g or m8g); no storage autoscaling; AWS Backup offers neither continuous backup nor cross-Region copy for it |
| Aurora PostgreSQL | typically under 60 seconds, often under 30, with a replica | Different storage and pricing model; not evaluated here |

A minute or two of failover after an Availability Zone failure is acceptable for a task tracker. Sources: [Multi-AZ instance failover](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html) and [Multi-AZ DB cluster limitations](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts.Limitations.html).

**Storage.** Start with 100 GiB of gp3 and storage autoscaling up to a ceiling you choose. Below 400 GiB, gp3 gives a baseline of 3,000 IOPS and 125 MiB/s. Multi-AZ gp3 costs $0.23 per GB-month, so $23 a month at 100 GiB.

**Encryption at rest.** Encrypt with the customer-managed key `multica-rds` at creation. Both the encryption and the key choice are fixed for the instance's life; changing either later means a snapshot copy and restore, or a blue/green deployment. If the key is disabled, the instance becomes inaccessible after 2 hours and unrecoverable after 7 days.

**TLS.** `rds.force_ssl` is on by default from PostgreSQL 15, so the server already refuses plaintext. The client must also verify the server, because PostgreSQL clients default to `sslmode=prefer`. ECS has no ConfigMaps, so the backend task writes the regional CA bundle itself:

1. Terraform passes the bundle ([us-east-1-bundle.pem](https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem), three certificates, 4.6 KB) to a small init container as the plain environment variable `RDS_CA_BUNDLE`. The bundle is public, not a secret.
2. The init container runs the backend image with its entry point overridden to `sh -c`, and writes the variable to `/ca/us-east-1-bundle.pem` on a task volume.
3. The backend container waits for it (`dependsOn` with condition `SUCCESS`) and mounts the same volume read-only at `/etc/multica/ca-certs`.
4. The connection string points at the file:

```text
postgres://multica:<password>@<instance>.<id>.us-east-1.rds.amazonaws.com:5432/multica?sslmode=verify-full&sslrootcert=/etc/multica/ca-certs/us-east-1-bundle.pem
```

Unlike the Helm chart, the task definition does not set `SSL_CERT_DIR`, so Multica does not hand this bundle on to agent daemons. The key service's image, which the database admin task uses too, carries the same public bundle, and its connection strings use `verify-full` as well.

**No RDS Proxy, no PgBouncer.** The backend connects directly to the instance endpoint. Each backend process keeps its own pool of at most 25 connections (`DATABASE_MAX_CONNS`), so two tasks stay far below the instance's connection limit. A pooler would add nothing and would break things:

- **PgBouncer in transaction mode breaks the advisory locks.** Multica takes session-level advisory locks: the migrator holds `pg_advisory_lock` while it migrates, and several background jobs use `pg_try_advisory_lock` so only one replica runs them. A transaction pooler hands the next statement to whichever server connection is free, so a lock can be taken on one connection and released on another, or never released. Multica's self-hosting guide says a pooler lets you raise the pool size, but it does not mention this.
- **RDS Proxy pins those sessions.** It keeps any session that calls `pg_advisory_lock` or `pg_try_advisory_lock` on one database connection for as long as the client stays connected, which removes the point of the proxy ([RDS Proxy pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html)).

**Extensions.** `pgcrypto` and `pg_trgm` are required, and both are trusted on RDS. The `multica` role, as owner of its database, installs them during the first migration without `rds_superuser` ([RDS extensions](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.FeatureSupport.Extensions.html)). The optional `pg_bigm` improves search for Chinese, Japanese and Korean text; it is available on RDS 17 but not trusted, so create it as the master user before the first deployment if you want it. Do not install `pg_cron`: Multica runs its usage rollups in-process.

**Roles.**

- **Master user:** RDS manages its password in Secrets Manager and rotates it every 7 days by default. Only administrators use it, and only through the database admin task. That task is a one-off ECS task, `multica-db-admin`, built from the key service's image, which has `psql`. It receives the master credentials from that secret through `secrets` entries and runs `sleep` as its command. An operator opens `psql` in it through ECS Exec, then stops the task. Its execution role may read only the master secret; its task role may only open ECS Exec channels.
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

- **Database Insights:** Performance Insights reached end of life on 31 July 2026; its replacement is CloudWatch Database Insights. The Standard mode keeps 7 days at no cost. AWS's own pages disagree on the default mode, so set it explicitly ([Database Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Database-Insights.html)).
- **Logs:** export the PostgreSQL log to CloudWatch Logs, with `log_min_duration_statement` set in a custom parameter group to catch slow queries.

## Encryption and secrets

**KMS keys.** Use four symmetric customer-managed keys, each with automatic rotation on its default yearly schedule:

| Key | Protects | Used by |
| --- | --- | --- |
| `multica-data-keys` | the data keys that seal agent secrets | backend task role: `kms:Decrypt`; key service task role: `kms:GenerateDataKeyWithoutPlaintext` |
| `multica-rds` | database storage and snapshots | RDS |
| `multica-s3` | the attachments bucket (SSE-KMS with an S3 Bucket Key) | backend task role, through S3 only |
| `multica-secrets` | the Secrets Manager secrets | the task execution roles, through Secrets Manager only |

Each key costs $1 a month. Its first and second rotations each add $1 a month; later rotations are free. Requests cost $0.03 per 10,000 ([KMS pricing](https://aws.amazon.com/kms/pricing/)). Deleting a key takes a waiting period of 7 to 30 days, and losing a key loses its data. Deny `kms:ScheduleKeyDeletion` to everyone except a break-glass role.

**Agent secret encryption.** This is Multica's own envelope encryption for the agent environment variables, launch arguments and MCP configs users enter ([docs/agent-secret-encryption.md](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/docs/agent-secret-encryption.md)).

- **Data keys:** 256-bit keys live in the database table `data_encryption_key`, wrapped by `multica-data-keys`.
- **Unwrapping:** every backend task unwraps them at start with `kms:Decrypt` and keeps them in memory only. It seals new values with AES-256-GCM under the newest key.
- **New keys:** the backend checks the table for new keys every hour (`MULTICA_DATA_KEY_RELOAD_INTERVAL`).
- **Who adds keys:** the backend never adds keys. A separate key service does: here, an ECS task definition `multica-key-service` that an operator runs on demand with `aws ecs run-task`. It has its own task role and security group, and its image holds the AWS CLI, `psql` and a short script with three commands: `wrap`, `check` and `insert`. It connects as the database role `multica_keys`, which may only `SELECT` and `INSERT` on that table; the connection string comes from the secret `multica/prod/key-service`.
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

3. **Add the first key, checked.** Upstream requires proof that the backend can unwrap a key before it is inserted: a row is permanent, and one the backend cannot unwrap is skipped and logged on every poll. The script's three commands:

```bash
# wrap ID: print a fresh data key, wrapped; only KMS can open it.
aws kms generate-data-key-without-plaintext \
  --key-id "$KMS_KEY_ARN" --key-spec AES_256 \
  --encryption-context multica:purpose=data-encryption-key,multica:key_id=$ID \
  --query CiphertextBlob --output text

# check ID WRAPPED: unwrap it and print only the key's ARN, never the plaintext.
echo "$WRAPPED" | base64 -d > key.bin
aws kms decrypt --key-id "$KMS_KEY_ARN" --ciphertext-blob fileb://key.bin \
  --encryption-context multica:purpose=data-encryption-key,multica:key_id=$ID \
  --query KeyId --output text

# insert ID WRAPPED: store the row.
psql "$KEY_SERVICE_DATABASE_URL" -c \
  "INSERT INTO data_encryption_key (id, wrapped_key) VALUES ($ID, decode('$WRAPPED', 'base64'))"
```

The operator runs the task three times, passing the command and arguments as a container override:

- `wrap 1` under the key service's own task role. The wrapped key appears in the task's log.
- `check 1 <wrapped>` with the task role overridden to `multica-backend`, so the check proves exactly the backend's permission. Overriding the role needs `iam:PassRole` on it, which only the operators who manage keys get.
- `insert 1 <wrapped>`, again under the key service's role, only after the check printed the key's ARN.

4. **Wait for every task.** Each backend task must log `data keys loaded` with `latest_key_id` 1. That happens within an hour, or at once after a new deployment.
5. **Seal existing values.** Run `./agent_secrets encrypt` in a backend task through ECS Exec, then `./agent_secrets status`; every `*_plaintext` count must be 0.

After that:

- **Rotation:** run the same three steps with the next id, for example monthly. Old values stay readable under their own key.
- **Suspected exposure:** add a new key, confirm every task loaded it, then run `./agent_secrets reencrypt`.
- **A hard dependency:** once a key is in the table, the backend refuses to start without working KMS access. A broken key policy or a disabled key takes Multica down.
- **Region-level recovery:** the wrapped keys only open with a key in us-east-1. If you need to restore in another region, create `multica-data-keys` as a multi-Region key from the start and replicate it there. Multica pins one key ARN that every stored data key must open under, so moving to a different key later is a migration, not a setting change. A replica is billed as its own key.

**Secrets Manager, read by ECS.** ECS injects secrets into the containers at task start, so there is no secrets operator to run. One secret, `multica/prod/app`, holds what the backend needs as a JSON object:

- `DATABASE_URL`
- `JWT_SECRET`
- `SMTP_USERNAME` and `SMTP_PASSWORD`
- `REDIS_URL`
- `MULTICA_SLACK_SECRET_KEY`: a base64-encoded 32-byte key (`openssl rand -base64 32`) that encrypts the Slack tokens Multica stores. Without it the Slack integration is off. Replacing or losing it makes every connected Slack app unreadable; to rotate it, deploy the old key as `MULTICA_SLACK_SECRET_KEY_PREVIOUS` and re-seal the stored rows with upstream's `rekey_secrets` command.

The backend task definition maps each JSON key to an environment variable with a `secrets` entry whose `valueFrom` names the secret and the key, for example `arn:aws:secretsmanager:us-east-1:<account>:secret:multica/prod/app-<suffix>:DATABASE_URL::`. The task execution role, not the task role, reads them: it needs `secretsmanager:GetSecretValue` on that secret and `kms:Decrypt` on `multica-secrets`. `multica/prod/key-service` works the same way for the key service. RDS keeps the master password in its own managed secret; have it encrypted with `multica-secrets` too (`master_user_secret_kms_key_id` in Terraform). Each of these three secrets costs $0.40 a month.

A running task never sees a changed value. After changing a secret, start a new deployment of the service; for the backend that means a brief outage, because its deployments stop the old tasks first.

## Load balancer: internal ALB, TLS, WAF and DNS

**One hostname, internal only.** Users reach the web UI and the API on one hostname, for example `multica.example.com`. It resolves only inside the VPC and through ZPA, and it points at an internal Application Load Balancer in the private app subnets; nothing about Multica is published on the internet. The frontend proxies the API paths (`/api`, `/auth`, `/mcp`, the OAuth endpoints) to the backend. WebSocket connections go straight to the backend, because the frontend's proxy forwards plain HTTP only, not the WebSocket upgrade: `/ws` and `/ws/*` for browsers, as in upstream's reverse-proxy layout, and `/api/daemon/ws` for agent daemons. With one origin, cookies need no `COOKIE_DOMAIN` and CORS allows only that origin. Live document co-editing (collab) stays off; turning it on needs a route for `/collab` as well.

| Part | Setting |
| --- | --- |
| Scheme | internal, in the private app subnets of all three Availability Zones |
| HTTPS listener | port 443, ACM certificate for `multica.example.com`, security policy `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` |
| HTTP listener | port 80, redirect to 443 |
| Rules on 443 | paths `/ws`, `/ws/*` and `/api/daemon/ws` → backend target group; default action → frontend target group |
| Internal listener | port 8080, plain HTTP, reachable only from the frontend's security group; forwards everything to the backend target group |
| Frontend target group | IP targets on port 3000, health check `GET /login` expecting 200, deregistration delay 30 seconds |
| Backend target group | IP targets on port 8080, health check `GET /health` expecting 200, deregistration delay 15 seconds |
| Idle timeout | 120 seconds |

Notes on these settings:

- **TLS policy:** the one above is AWS's recommendation. It offers TLS 1.3 and 1.2, with hybrid post-quantum key exchange on TLS 1.3. The API and Terraform default is still `ELBSecurityPolicy-2016-08`, so set it explicitly ([ALB security policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)).
- **Port 80:** a user who types the bare hostname lands on port 80 first. The redirect only helps if the ZPA application segment includes port 80 as well.
- **Idle timeout:** Multica pings each WebSocket every 54 seconds. That keeps connections just inside the ALB's 60-second default, so 120 seconds adds headroom. ALBs support WebSockets natively.
- **Deregistration delay:** the default of 300 seconds would hold every backend deployment open for five minutes, because ECS stops the old tasks before it starts new ones. Browsers and daemons reconnect on their own, so 15 seconds is enough ([target groups](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-target-groups.html)).
- **Target registration:** ECS registers and deregisters each task's IP address in its service's target group itself.

**Certificate.** A public ACM certificate for `multica.example.com`, validated by DNS. Only the validation record goes into the company's public zone; the hostname itself needs no public record. Laptops trust the certificate without any company CA.

**DNS.** A Route 53 private hosted zone named `multica.example.com`, associated with the VPC, holds one alias record at its apex for the internal ALB. Only that one name is answered privately; the rest of `example.com` resolves as before. The App Connectors use the VPC's resolver, so they find the ALB through this zone.

**WAF.** Associate a regional web ACL with the ALB; AWS WAF protects internal resources as well as internet-facing ones ([WAF FAQ](https://aws.amazon.com/waf/faqs/)). Behind ZPA every request comes from an authenticated employee's device, so the WAF guards against a compromised device or a careless insider, not the open internet. Run the rules in Count mode during the pilot, review the WAF logs, then switch to Block.

- **`AWSManagedRulesCommonRuleSet`, with `SizeRestrictions_BODY` overridden to Count.** That rule blocks every request body over 8 KB ([baseline rule groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html)). Multica accepts uploads up to 100 MiB, and long issue descriptions exceed 8 KB too, so leaving it on breaks the product. The other rules then inspect only the first 8 KB of each body.
- **`AWSManagedRulesKnownBadInputsRuleSet`.**
- **No IP reputation list and no rate-based rule.** Both key on the client address, which here is always the private address of an App Connector or a frontend task: a reputation list would never match, and a rate-based rule would throttle all users together.

In us-east-1 a web ACL costs $5 a month, each rule $1 a month, and requests $0.60 per million, so this web ACL costs $7 a month plus requests. From 1 February 2027, AWS WAF instead bills $0.01 an hour per protected resource, about $7.30 a month for this ALB, plus the same $0.60 per million requests ([WAF pricing](https://aws.amazon.com/waf/pricing/)).

**Access logs.** ALB access logs record an App Connector's address as the client on the HTTPS listener, and a frontend task's on the internal listener; never the user's. Who did what is answered by ZPA's own logs together with Multica's.

## Attachments: S3

Attachments go to S3, and the backend streams every download itself (`ATTACHMENT_DOWNLOAD_MODE=proxy`). Files therefore travel the same path as every other request, through ZPA and the internal ALB, and the bucket never has to be reachable from a laptop. Fargate tasks have no shared disk, so local uploads are not an option with two backend tasks anyway.

**The bucket.**

- **Name:** for example `multica-attachments-<account>`, in us-east-1.
- **Access:** keep all four Block Public Access settings on, and set Object Ownership to bucket owner enforced, which disables ACLs.
- **Encryption:** SSE-KMS with `multica-s3` and an S3 Bucket Key, which cuts the KMS requests.
- **Versioning:** on, with a lifecycle rule that expires noncurrent versions after a recovery window you choose. Multica deletes objects when attachments or workspaces are purged; versioning keeps them recoverable for that window.
- **Bucket policy:** deny requests without TLS (`aws:SecureTransport` false), and deny requests that do not come through the VPC's S3 gateway endpoint (`aws:SourceVpce`), except from the administrator and backup roles.

**Multica's settings:**

- `S3_BUCKET`: the bucket name only.
- `S3_REGION`: `us-east-1`.
- `ATTACHMENT_DOWNLOAD_MODE`: `proxy`.
- No `AWS_ACCESS_KEY_ID`: the SDK picks up the task role's credentials ([Multica: file storage](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md#file-storage-optional)).

**Why `proxy`.**

- **Uploads** already travel browser → frontend → backend → S3.
- **Downloads** come back the same way. No presigned S3 links and no CDN, so nothing has to be published outside ZPA.
- **Avatars:** on a private bucket, Multica serves them through `/api/avatars/…` in the same mode.
- **The cost:** download traffic passes through the backend tasks, the ALB and the App Connectors. For a task tracker whose largest file is 100 MiB, that is modest.

Set the mode explicitly. Multica's other modes do not fit: `presign` and `cloudfront` send browsers to S3 or to a public CDN, outside ZPA, and the default `auto` may choose one of them.

**Backend permissions.** Multica writes, reads and deletes objects. When it purges a workspace or deletes an account, it also lists the objects under that prefix first. The backend's task role therefore gets:

- `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*`; `s3:DeleteObject` also covers Multica's batch deletes.
- `s3:ListBucket` on `arn:aws:s3:::<bucket>`. Without it, purges fail and leave objects behind, and S3 answers a request for a missing object with 403 instead of 404.
- `kms:GenerateDataKey` and `kms:Decrypt` on `multica-s3`, conditioned on `kms:ViaService` = `s3.us-east-1.amazonaws.com`.

**Cost.** S3 Standard costs $0.023 per GB-month for the first 50 TB in us-east-1.

## Realtime fan-out: ElastiCache for Valkey

**Why it is needed.** Each backend task pushes live updates to the browsers and daemons connected to it. With two or more tasks, the tasks relay events to each other through Redis or Valkey (`REDIS_URL`). Without it, users on different tasks miss each other's updates until they reload. The same connection also keeps the login rate limits and the invitation limits shared across tasks.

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

Multica signs users in with one-time codes sent by email. Without a mail provider, the production build writes every code into the backend log (`[DEV] Verification code for <email>: <code>`), which is no way to run a company tool. Multica can send through Resend's API or through any SMTP server; SMTP wins when `SMTP_HOST` is set. SES's SMTP interface fits this design: it has a VPC endpoint, so mail leaves through AWS without an internet route from the tasks.

**1. Sending domain.**

- **Subdomain:** create a domain identity in SES for a dedicated subdomain, for example `notify.example.com`. Its sending reputation then stays separate from the company's main mail.
- **DKIM:** turn on Easy DKIM with 2048-bit keys. SES gives three CNAME records for Route 53.
- **Custom MAIL FROM:** use `bounce.notify.example.com`. It needs exactly one MX record, `10 feedback-smtp.us-east-1.amazonses.com`, and a TXT record, `"v=spf1 include:amazonses.com ~all"` ([MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html)).
- **DMARC:** publish a TXT record at `_dmarc.notify.example.com`, starting with `v=DMARC1; p=none; rua=mailto:<report address>`. Move to `quarantine` and then `reject` once the reports are clean, as AWS recommends ([DMARC](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)).

**2. Production access, requested first.** A new account's SES is in a sandbox for each region separately ([production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)):

- **Sandbox limits:** mail goes only to verified addresses, at most 200 messages in 24 hours and one per second.
- **How to request:** use the console's account dashboard, or `aws sesv2 put-account-details --production-access-enabled --mail-type TRANSACTIONAL --website-url …`.
- **Lead time:** AWS answers within 96 hours.

Until then, verify the pilot users' addresses individually.

**3. Configuration set.** Create a configuration set `multica` and make it the identity's default, so Multica needs no special header.

- **TLS policy:** set it to Require, so SES never hands a login code to a receiving server over an unencrypted connection.
- **Event destination:** send bounces, complaints, rejects and delivery delays to SNS or CloudWatch, with an alarm. The account-level suppression list is on by default ([suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html)).

**4. SMTP credentials.** SES SMTP needs credentials derived from an IAM user's long-term access key. Temporary credentials, and so task roles, cannot be used ([SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)). Create a user `ses-smtp-multica` whose only permission is sending from that one address:

```json
{"Effect": "Allow", "Action": "ses:SendRawEmail",
 "Resource": ["arn:aws:ses:us-east-1:<account>:identity/notify.example.com",
              "arn:aws:ses:us-east-1:<account>:configuration-set/multica"],
 "Condition": {"StringEquals": {"ses:FromAddress": "noreply@notify.example.com"}}}
```

The SMTP username is the access key ID; the SMTP password is derived from the secret key for the region. Store both in `multica/prod/app`.

- **Rotation:** IAM allows two access keys per user. Create the second key, derive its password, update the secret, redeploy the backend, then delete the old key.
- **Alternative:** SES Mail Manager's authenticated SMTP ingress endpoint, which AWS now calls the recommended SMTP option. It uses a password or a Secrets Manager secret instead of an IAM user, offers STARTTLS on ports 25 and 587 only, and has its own VPC endpoint. Its per-message pricing was not checked for this document. Evaluate it if company policy forbids long-lived IAM keys.

**5. Network.** The interface endpoint `com.amazonaws.us-east-1.email-smtp`, with private DNS, keeps SMTP inside the VPC. Its security group allows 465 from the backend tasks ([SES VPC endpoints](https://docs.aws.amazon.com/ses/latest/dg/send-email-set-up-vpc-endpoints.html)). SES accepts only TLS 1.2 and 1.3.

**6. Multica's settings.**

```text
SMTP_HOST=email-smtp.us-east-1.amazonaws.com
SMTP_PORT=465                          # implicit TLS; Multica turns it on for port 465
SMTP_FROM_EMAIL=noreply@notify.example.com
SMTP_USERNAME=<from Secrets Manager>
SMTP_PASSWORD=<from Secrets Manager>
```

Port 465 encrypts from the first byte, so there is no STARTTLS step that could be stripped. At start the backend logs `EmailService: SMTP relay email-smtp.us-east-1.amazonaws.com:465 (implicit-tls)`. After the first login, the log should no longer contain verification codes.

**Links in mails.** Invitation mails link to `https://multica.example.com`, which only opens through ZPA. A login code itself works anywhere, but the page it is typed into is also behind ZPA.

**Cost.** $0.10 per 1,000 emails at the à la carte rate. Accounts and regions with no SES use since 1 June 2025 start on the Essentials plan instead, at $0.16 per 1,000 from 21 July 2026, and can switch ([SES pricing](https://aws.amazon.com/ses/pricing/)).

## Deploying Multica

**Images in ECR.** For each fork release, the release pipeline copies the backend and web images (`ghcr.io/paswolf/multica-backend`, `multica-web`) into the account's ECR with the same tags, keeping both architectures (`crane copy`, or `skopeo copy --all`). The key service's image (the AWS CLI, `psql` and its script) lives there too. Turn on tag immutability and image scanning. Use fork release v0.15.0-paswolf.3 or later: from that release on, the install command in the app and `multica update` fetch the fork's CLI, not upstream's.

**No Helm chart, so the privacy settings move into Terraform.** On Kubernetes the fork's published chart sets the privacy defaults itself, and its release recipe refuses a chart that lacks one. The images do not carry them: a task definition without them gets upstream's defaults, which leave self-host telemetry and the community theme store on. Product analytics stays inert without a PostHog key, and the VCS integration stays off unless set to `true`, but nothing should depend on what upstream's defaults are in the next release. The backend's task definition therefore sets all four, and the pipeline runs a check on the planned task definitions (`terraform show -json`) that fails the deployment if any is missing or different:

```text
DO_NOT_TRACK=1
ANALYTICS_DISABLED=true
MULTICA_VCS_INTEGRATION_ENABLED=false
MULTICA_THEME_REGISTRY_URL=off
```

**The backend's other settings** (plain `environment` entries, readable in Git):

```text
APP_ENV=production
PORT=8080
MULTICA_APP_URL=https://multica.example.com
FRONTEND_ORIGIN=https://multica.example.com
CORS_ALLOWED_ORIGINS=https://multica.example.com
ALLOW_SIGNUP=false
ALLOWED_EMAIL_DOMAINS=example.com          # colleagues may sign up
ACCESS_ALLOWED_EMAILS=*@example.com        # nobody else, invited or not
SMTP_HOST=email-smtp.us-east-1.amazonaws.com
SMTP_PORT=465
SMTP_FROM_EMAIL=noreply@notify.example.com
S3_BUCKET=multica-attachments-<account>
S3_REGION=us-east-1
ATTACHMENT_DOWNLOAD_MODE=proxy
REDIS_CLUSTER_MODE=true
MULTICA_DATA_KEY_KMS_KEY_ID=arn:aws:kms:us-east-1:<account>:key/<id>
RATE_LIMIT_TRUSTED_PROXIES=<app subnet ranges>
MULTICA_TRUSTED_PROXIES=<app subnet ranges>
RATE_LIMIT_AUTH=60
RATE_LIMIT_AUTH_VERIFY=120
```

The secrets (`DATABASE_URL`, `JWT_SECRET`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `REDIS_URL`, `MULTICA_SLACK_SECRET_KEY`) come from `multica/prod/app` through `secrets` entries, as described under Encryption and secrets. The rate-limit values are explained under Access through Zscaler ZPA. ECS sets `AWS_REGION` in every task itself. Leave `GOOGLE_CLIENT_ID` unset: Google sign-in needs Google's domains, which the firewall does not allow.

**The frontend's settings:**

```text
HOSTNAME=0.0.0.0
PORT=3000
REMOTE_API_URL=http://<internal ALB DNS name>:8080
```

The frontend proxies the API paths to `REMOTE_API_URL`; the ALB's internal listener on 8080 hands them to the backend (see the load balancer section).

**The backend task, in outline.** Terraform builds the task definition; the parts that matter:

```json
{
  "family": "multica-backend",
  "requiresCompatibilities": ["FARGATE"],
  "networkMode": "awsvpc",
  "runtimePlatform": {"cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX"},
  "cpu": "1024", "memory": "2048",
  "taskRoleArn": "arn:aws:iam::<account>:role/multica-backend",
  "executionRoleArn": "arn:aws:iam::<account>:role/multica-backend-execution",
  "volumes": [{"name": "ca"}],
  "containerDefinitions": [
    {"name": "rds-ca", "essential": false,
     "image": "<account>.dkr.ecr.us-east-1.amazonaws.com/multica-backend:<tag>",
     "entryPoint": ["sh", "-c"],
     "command": ["printf '%s' \"$RDS_CA_BUNDLE\" > /ca/us-east-1-bundle.pem"],
     "environment": [{"name": "RDS_CA_BUNDLE", "value": "<bundle>"}],
     "mountPoints": [{"sourceVolume": "ca", "containerPath": "/ca"}]},
    {"name": "backend", "essential": true,
     "image": "<account>.dkr.ecr.us-east-1.amazonaws.com/multica-backend:<tag>",
     "portMappings": [{"containerPort": 8080}],
     "dependsOn": [{"containerName": "rds-ca", "condition": "SUCCESS"}],
     "mountPoints": [{"sourceVolume": "ca", "containerPath": "/etc/multica/ca-certs", "readOnly": true}],
     "linuxParameters": {"initProcessEnabled": true, "capabilities": {"drop": ["ALL"]}},
     "environment": ["… the settings above …"],
     "secrets": [{"name": "DATABASE_URL",
                  "valueFrom": "arn:aws:secretsmanager:us-east-1:<account>:secret:multica/prod/app-<suffix>:DATABASE_URL::"}],
     "logConfiguration": {"logDriver": "awslogs", "options": {
       "awslogs-group": "/multica/backend", "awslogs-region": "us-east-1", "awslogs-stream-prefix": "backend"}}}
  ]
}
```

The frontend's task definition is the same shape without the CA container: `multica-web`, 0.5 vCPU and 1 GB, port 3000, its own log group.

**Delivery.** A pipeline with an IAM role (for example through OIDC federation from the CI system) runs `terraform apply` with the new image tag. ECS's API is a regional AWS endpoint, so the pipeline needs no network path into the VPC. Each apply registers new task definition revisions, and ECS deploys them as configured under ECS cluster and services. For a new backend release, the pipeline first scales the backend to zero and waits for its tasks to stop, as described there.

**Upgrades.** Each Multica release follows the same five steps:

1. Read the fork's changelog.
2. Copy the images to ECR.
3. Take a manual RDS snapshot.
4. Apply the new tag.
5. Smoke-test.

What the upgrade does to the running service:

- **The backend goes down briefly.** The pipeline stops both backend tasks and waits until they have exited; then the new ones start, run the database migrations and serve. Expect the outage to last as long as the migrations plus start-up.
- **The frontend stays up.** It rolls over without an outage.
- **Rollback is a restore.** Migrations are one-way in practice: an older release is not guaranteed to run on a newer schema. Rolling back past a migration means restoring the snapshot or using point-in-time restore. For the same reason, the backend's deployment circuit breaker must not roll back on its own.

**Smoke test after every deployment:**

- `GET /readyz` returns `{"status":"ok","checks":{"db":"ok","migrations":"ok"}}`.
- A login code arrives by email, and the backend log contains no `[DEV] Verification code`.
- Two browsers see each other's changes live. That proves Valkey only when their WebSockets reach different backend tasks, so try several browser sessions.
- An attachment uploads and downloads.
- An agent daemon installed with the command from the UI connects through ZPA.
- The backend log confirms the privacy defaults (`self-host telemetry disabled`, `analytics disabled`, `theme store: turned off`) and, once encryption is on, `data keys loaded`.

## Operations: monitoring, backup and recovery

**Health checks.** The backend serves `/health` for liveness and `/readyz` (alias `/healthz`), which also checks the database and that migrations are complete ([Multica: health check](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md#health-check)). The ALB checks `/health` and the frontend's `/login`, and ECS replaces tasks that fail.

**Logs.** All of these go to CloudWatch Logs, each log group with an explicit retention period; CloudWatch keeps logs forever by default:

- container logs, one group per service;
- the PostgreSQL log;
- WAF logs, in a log group whose name starts with `aws-waf-logs-`;
- ALB access logs (to S3);
- VPC Flow Logs;
- SES bounce and complaint events.

ZPA keeps its own record of who connected to the application segment, from which device and when. Ask the Zscaler administrators to stream it to the company's log platform, because the AWS side only ever sees App Connector addresses.

**Metrics.** Multica can serve Prometheus metrics on a separate listener (`METRICS_ADDR`, off by default; the public port never serves them). Leave it off unless a Prometheus scraper runs in the VPC.

**Alarms.**

| Signal | Metric | Alarm when |
| --- | --- | --- |
| Tasks behind the ALB | `HealthyHostCount` per target group | below 1 |
| Errors | `HTTPCode_Target_5XX_Count`, `HTTPCode_ELB_5XX_Count` | above the normal rate for 5 minutes |
| Deployments | ECS service deployment events in EventBridge | a deployment fails |
| Database | `CPUUtilization`, `FreeStorageSpace`, `FreeableMemory`, `DatabaseConnections` | near capacity |
| App Connectors | their status in ZPA | fewer than two connected |
| Mail reputation | SES `Reputation.BounceRate`, `Reputation.ComplaintRate` | rising, well before SES's review thresholds |

**Backups.**

| Data | Protection | Notes |
| --- | --- | --- |
| Database | RDS automated backups with point-in-time restore; AWS Backup with a copy to a second region | Point-in-time restore usually reaches the last five minutes |
| Attachments | S3 versioning; optionally replication to the second region | Deleted objects stay recoverable for the noncurrent-version window |
| Agent-secret data keys | inside the database, wrapped by KMS | Useless without `multica-data-keys`; see the multi-Region note under Encryption |
| Configuration | Terraform and task definitions in Git; secrets in Secrets Manager | Secrets Manager can replicate secrets to the second region |

**Restore drill.** Each quarter, restore the latest snapshot to a scratch instance and point a throwaway backend task at it. `./agent_secrets status` shows the sealed values per key, and the backend's start-up proves KMS access: it refuses to start if no data key unwraps, and logs `data keys loaded` when they do.

**Failure scenarios.**

| Failure | Effect | Recovery |
| --- | --- | --- |
| A task or an Availability Zone | Tasks in other zones keep serving; RDS fails over in typically 60 to 120 seconds | Automatic; ECS replaces tasks, pgx reconnects |
| One App Connector, or the NAT gateway in its zone | ZPA sends new connections through the other connector; open connections drop and reconnect | Automatic, as long as one connector remains |
| The Slack firewall's zone, its firewall endpoint or its NAT gateway | Slack messages wait; the rest of Multica keeps working | Automatic when it returns; each Slack app reconnects |
| ZPA itself, or the company identity provider | Nobody can reach Multica; the service and its data are unaffected | Wait for the provider. There is no second way in for users |
| Valkey unavailable | Login requests fail with 503; live updates stop crossing tasks | Automatic when Valkey returns |
| `multica-data-keys` disabled or its policy broken | Backend tasks refuse to start once data keys exist | Re-enable the key or fix the policy |
| `multica-rds` disabled | RDS becomes inaccessible after about 2 hours, and unrecoverable after 7 days. A broken key policy does not stop a running instance | Re-enable the key, then start the instance again |
| A failed backend upgrade | No backend task runs (see ECS cluster and services) | Fix forward, or restore the snapshot taken before the upgrade and deploy the previous release |
| A release that misbehaves | Depends on the release | Restore the snapshot taken before the upgrade |
| The whole region | Multica is down | Restore the copied backup, the S3 replica and the key replica in the second region, and rebuild from Terraform, including App Connectors there; plan for hours, not minutes |

## Security and privacy

**Nothing leaves on its own, except to Slack.** The tasks' only way out is the firewall, which passes HTTPS from the backend to Slack and nothing else; otherwise the NAT gateways serve only the App Connector subnets. On top of that, the backend's task definition turns off everything upstream Multica would send out, and the pipeline refuses a task definition without it:

- self-host telemetry (`DO_NOT_TRACK=1`);
- product analytics (`ANALYTICS_DISABLED=true`);
- the VCS integration;
- the community theme store.

The server-side LLM assist stays inert until someone configures a key.

**What goes to Slack.** Messages addressed to a Multica bot, the agent's replies and progress, and files exchanged in those conversations. When someone @-mentions the bot in a thread, Multica reads the thread's recent messages from Slack as context. Each agent gets its own Slack app, created from the manifest in Multica's Slack guide in the company's Slack workspace; its tokens are stored encrypted with `MULTICA_SLACK_SECRET_KEY`. A Slack user must first link their Slack account to their Multica account through a link to Multica's own address, which opens only through ZPA, so only people ZPA admits can use the bot, and every message is checked against their workspace membership.

**But the agents run elsewhere.** Users connect Multica to AI coding tools through a daemon on their own machines. The issues, comments and repository context those agents work on go to whichever AI provider the user's tool is set up with. The server never calls those providers. Deciding which providers and accounts are approved, and which repositories may be connected, is a policy decision that belongs next to this design.

**Identity.**

- **Two gates.** ZPA admits only users whom the company identity provider authenticated and the ZPA access policy allows, from devices that run Zscaler Client Connector. Multica then asks for its own email code. Multica itself has no SAML or generic OIDC, so the identity provider is in the loop only through ZPA.
- **Who gets in:** only company addresses, enforced by `ACCESS_ALLOWED_EMAILS=*@example.com`. `ALLOWED_EMAIL_DOMAINS` alone is not enough: a pending invitation lets any address sign up regardless. `ACCESS_ALLOWED_EMAILS` also blocks existing and invited accounts outside the list, including their access tokens ([.env.example](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/.env.example)). During the pilot it lists the pilot team instead. `DISABLE_WORKSPACE_CREATION` or `WORKSPACE_CREATION_ALLOWED_EMAILS` limit who may create workspaces.
- **Leavers:** disabling the account in the identity provider ends the person's ZPA access, and with it the path of every browser session, desktop app and daemon they run. How quickly depends on how the company's ZPA tenant learns of it, through SCIM provisioning or the next re-authentication; confirm that with the Zscaler administrators. Their Multica sessions, personal access tokens and daemon tokens stay valid inside Multica (sessions renew themselves while in use, 30 days by default, `AUTH_TOKEN_TTL`), but nothing can reach the app without ZPA. Removing leavers from their Multica workspaces still belongs in the offboarding checklist.

**Encryption.**

|  | In transit | At rest |
| --- | --- | --- |
| Laptop to ALB | TLS 1.3 or 1.2 from the browser or daemon to the ALB, inside ZPA's own encrypted tunnels |  |
| ALB to tasks; frontend to ALB on 8080 | plain HTTP inside the VPC |  |
| Database | TLS, server certificate verified (`verify-full`) | KMS key `multica-rds` |
| Valkey | TLS (always on for serverless) | ElastiCache encryption |
| Mail to SES | implicit TLS on 465; onward delivery only over TLS (configuration set) |  |
| Attachments | through the backend, HTTPS to S3 | SSE-KMS, `multica-s3` |
| Agent secrets |  | AES-256-GCM under KMS-wrapped data keys, on top of the database encryption |
| Task storage |  | Fargate encrypts each task's ephemeral storage |

The plaintext hops all stay inside the private app subnets: the ALB to the tasks, and the frontend's API calls to the ALB's internal listener on port 8080, which carry session cookies and login codes. Multica's images have no option for TLS on the containers themselves.

**AWS credentials.**

- **One static key:** the only long-lived AWS key is the SES SMTP user's, which may send from one address and do nothing else. Every other AWS call uses short-lived task role credentials.
- **Bound KMS permissions:** both roles on the agent-secret key are tied to Multica's encryption context.
- **Separate roles:** each service has its own task role (what the code may do) and execution role (what ECS may fetch for it: images, logs, secrets).
- **Audit trail:** CloudTrail records every KMS call and every ECS Exec session start, so each use of the agent-secret key and each shell in a container is attributable.

**Containers.**

- **Network:** every task has its own network interface and security groups, so each service can reach only what its group allows.
- **Capabilities:** both containers drop all Linux capabilities. Fargate never runs privileged containers.
- **Shell access:** ECS Exec is on only for the backend, for `agent_secrets` and diagnosis, and for the database admin task. Only an operator role may call `ecs:ExecuteCommand`, and CloudTrail records who opened which session. Recording what was typed needs `script` in the image, which the backend's Alpine base lacks; adding it is a small fork patch.
- **Running as root:** the backend image runs as root (its Dockerfile sets no user); the frontend runs as an unprivileged user. Running the backend as non-root through the container's `user` setting is a follow-up to test.

**Supply chain.**

- **Pinned images:** a deployment uses only images copied into ECR, pinned by the release tag, with ECR scanning on.
- **Tracking upstream:** the fork tracks upstream Multica as a documented patch series rebased onto each release.
- **Where images are built:** today a maintainer builds and publishes the fork's images from a workstation. For production, move that build into CI so each image has a traceable build record.

## Sizing and cost

**Starting size.**

- **Compute:** two backend tasks of 1 vCPU and 2 GB, and two frontend tasks of 0.5 vCPU and 1 GB, on Graviton.
- **Database:** db.m8g.large with 100 GiB.
- **Cache:** serverless Valkey.
- **Access:** two App Connectors on m5a.xlarge.

That is generous for one company's task tracker. Watch the database's CPU and memory and the tasks' usage during the pilot before changing anything. The backend scales out by raising the service's task count, which Valkey and S3 already support.

**Monthly baseline** (us-east-1, on-demand, 730 hours). Prices come from the AWS Price List published 3 to 11 December 2026 and AWS's on-demand EC2 and EBS price data, read on 12 December 2026, and from the Network Firewall pricing page, read on 13 December 2026.

| Item | Rate | Per month |
| --- | --- | --- |
| ECS orchestration | no charge | $0.00 |
| Fargate, backend: 2 tasks of 1 vCPU and 2 GB, ARM | $0.03238 per vCPU-hour + $0.00356 per GB-hour | $57.67 |
| Fargate, frontend: 2 tasks of 0.5 vCPU and 1 GB, ARM | the same rates | $28.84 |
| RDS db.m8g.large, Multi-AZ instance | $0.336 an hour | $245.28 |
| RDS storage: 100 GiB gp3, Multi-AZ | $0.23 per GB-month | $23.00 |
| ALB, assuming 1 LCU | $0.0225 an hour + $0.008 per LCU-hour | $22.27 |
| WAF: web ACL and 2 rules, until 31 January 2027 | $5 + 2 × $1; $0.60 per million requests | $7.00 + requests |
| Interface endpoints: 7 in 3 AZs | $0.01 an hour each; $0.01 per GB | $153.30 + data |
| NAT gateways: 2, with their public IPv4 addresses | $0.045 + $0.005 an hour each; $0.045 per GB | $73.00 + data |
| App Connectors: 2 × m5a.xlarge | $0.172 an hour each (Linux rate; $0.230 if billed as RHEL) | $251.12 |
| App Connector disks: 2 × 80 GB gp3 | $0.08 per GB-month | $12.80 |
| ElastiCache Serverless for Valkey | 100 MB minimum at $0.084 per GB-hour; $0.0023 per million ECPUs | $6.13 + ECPUs |
| KMS: 4 keys | $1 per key, rising to $3 after the second yearly rotation | $4.00 |
| Secrets Manager: 3 secrets | $0.40 per secret | $1.20 |
| Route 53 private hosted zone | $0.50 per zone | $0.50 |
| Network Firewall endpoint for Slack, 1 AZ | $0.395 an hour; $0.065 per GB | $288.35 + data |
| NAT gateway chained to the firewall | its hourly charge is waived | −$32.85 |
| **Total** |  | **$1,142** |

**Not included, because each depends on usage:**

- CloudWatch Logs ingestion and storage, and Container Insights if turned on;
- data processed by the endpoints, the NAT gateways and the firewall ($0.065 per GB of Slack traffic);
- data transfer out to the ZPA cloud: what users download from Multica leaves AWS through the NAT gateways; the first 100 GB a month are free, then $0.09 per GB;
- S3 storage, at $0.023 per GB-month, and ECR storage;
- SES, at $0.10 to $0.16 per 1,000 emails, depending on the pricing plan;
- backup storage beyond what RDS includes;
- Database Insights Advanced, if chosen;
- the ZPA licences.

**Where the money goes.** Four lines make up 85% of the baseline: the firewall endpoint ($288), the database ($268 with storage), the App Connectors ($264 with disks) and the VPC endpoints ($153).

- **Firewall:** the price of Slack, $256 a month after the NAT gateway's waived hourly charge. Central filtered egress the company already runs would avoid it (see Network).
- **App Connectors and NAT:** together they are the AWS cost of ZPA, $337 a month, or $85 more if the connector AMI is billed at the RHEL rate. If the company already runs App Connectors in an AWS network that can reach this VPC, the baseline falls to about $841, plus the cost of connecting to that network: the Slack path then needs a NAT gateway of its own, whose hourly charge the firewall waives. The NAT gateways exist for the connectors; one of them also carries Slack.
- **Database:** Reserved Instances lower it. Price them after the pilot has shown the real size.
- **Fargate:** a Compute Savings Plan lowers it. Fargate Spot, which supports Graviton, could run the frontend for less; never the backend, whose restarts run migrations and drop every WebSocket.

**Compared with EKS.** The EKS design costs $1,157 a month on nearly the same basis, without ZPA; it leaves out its node disks and the hosted zone, a few dollars a month. ECS removes the control plane ($73) and the nodes ($197, replaced by $87 of Fargate), needs 7 interface endpoints instead of 13, and 2 WAF rules instead of 4. ZPA adds the App Connectors and their NAT gateways. Both designs run the same Slack firewall; here it reuses a connector's NAT gateway. The two baselines end up within $16 of each other; without the App Connectors, ECS is about $316 cheaper. The lean variants below cost $245 on EKS and $465 here, of which $337 is ZPA's AWS side; without App Connectors of its own, the ECS lean variant costs about $164.

## Lean variant

Apart from ZPA, most of the $1,142 buys three things: surviving the loss of a zone without anyone stepping in, AWS traffic that never crosses the internet, and outbound connections filtered at a firewall. A task tracker can start without them. The lean variant drops them and keeps the access path through ZPA unchanged. It also keeps every protection Multica itself relies on:

- the private database, reached over verified TLS;
- agent secrets sealed under KMS;
- login codes through SES;
- attachments in a private bucket;
- the WAF and the company-only access list;
- the privacy settings in the task definition.

It costs about **$465 a month**, of which $337 is the App Connectors and their NAT gateways.

**What changes.** Everything not in this table stays as described above.

| Part | Full design | Lean variant |
| --- | --- | --- |
| Availability Zones | three | two: the connector zones |
| Multica | two backend tasks and two frontend tasks | one of each, same sizes |
| Realtime fan-out | ElastiCache Serverless for Valkey | none: with one backend task, Multica relays events in memory |
| Database | db.m8g.large, Multi-AZ, 100 GiB | db.t4g.medium (2 vCPU, 4 GiB, burstable), Single-AZ, 20 GiB |
| Route to AWS | 7 interface endpoints | the App Connectors' NAT gateway in each zone; S3 still through the free gateway endpoint |
| Outbound filter | Network Firewall, passing only Slack | Route 53 Resolver DNS Firewall, answering only for listed names |

**One backend task, no Valkey.** Leave `REDIS_URL` out of `multica/prod/app` and `REDIS_CLUSTER_MODE` out of the task definition. The backend then logs `realtime: REDIS_URL is unset — using in-memory hub (single-node mode)` and keeps the login rate limits in memory, still at 60 and 120 a minute per App Connector. Slack's connection lease stays in the database either way. Both services run one task. The pipeline still scales the backend to zero before it deploys. The frontend's rolling update still starts the new task before stopping the old one, so frontend deployments cause no outage. A second backend task later needs Valkey back first.

**Database.**

- **Size:** db.t4g.medium in one zone, with storage autoscaling from 20 GiB. RDS runs db.t4g instances in Unlimited mode, so bursts beyond the baseline cost extra. Watch `CPUUtilization` and `CPUCreditBalance`. If the CPU stays high, db.m8g.large in one zone costs $75.19 a month more.
- **Unchanged:** backups, point-in-time restore, encryption, TLS and deletion protection.
- **The trade:** if its zone fails, the database is down until the zone returns. The alternative is a manual restore of the latest point in time into the other zone, followed by updating `DATABASE_URL` in `multica/prod/app` and redeploying the backend. Maintenance that needs a restart also takes the database offline in its weekly window, which a Multi-AZ instance shortens to a failover.

**Network.** Build only the two connector zones. Each holds the public, connector, app and data tiers, but no firewall tier. Each app subnet routes to the NAT gateway in its own zone, so the route out survives the loss of either zone.

- **Gateway endpoint.** The S3 gateway endpoint stays, so ECR's image layers and the attachments skip the NAT gateways' per-GB charge.
- **The rest of AWS.** Everything that used an interface endpoint now reaches AWS's public endpoints through the NAT gateways, over TLS as before: ECR, CloudWatch Logs, Secrets Manager, KMS, ECS Exec's `ssmmessages`, and SES SMTP on port 465.
- **Security groups.** `multica-endpoints` and `multica-valkey` go away. `multica-web`, `multica-backend` and `multica-key-service` get TCP 443 to the internet in place of their rules to the endpoints and the S3 prefix list: Fargate pulls the image, reads the secrets and writes the logs through each task's own interface. `multica-backend` also gets TCP 465 to the internet, for SES.

**Filtering outbound traffic by name.** With routes to the NAT gateways, every task has a path out, and its security group keeps it to port 443, plus 465 for the backend. Route 53 Resolver DNS Firewall narrows the path by name: the VPC's resolver answers only for listed domains and returns NXDOMAIN for everything else. One rule group, associated with the VPC:

| Priority | Domain list | Action |
| --- | --- | --- |
| 100 | the allowlist below | ALLOW, with `FirewallDomainRedirectionAction` set to `TRUST_REDIRECTION_DOMAIN` |
| 200 | `*` | BLOCK with NXDOMAIN; ALERT during the pilot |

| Allowlist | Why |
| --- | --- |
| `amazonaws.com`, `*.amazonaws.com` | AWS's service endpoints, the ALB's and the database's own names |
| `ec2.internal`, `*.ec2.internal` | the instances' own names in us-east-1 |
| `multica.example.com` | the private hosted zone, which the App Connectors resolve |
| `slack.com`, `*.slack.com` | the Slack integration |
| Zscaler's App Connector domains, and the package repositories of the connectors' RHEL base | the App Connectors: the rule group covers the whole VPC |

How the rule group behaves:

- **Rule order.** DNS Firewall evaluates the rules by priority, lowest first. The catch-all `*` rule is what turns the list into an allowlist.
- **CNAME chains.** By default, DNS Firewall checks every name in a CNAME chain against the list. Trusting the redirection on the allow rule spares listing the CDN names that Slack's and AWS's records point to ([rule settings](https://docs.aws.amazon.com/Route53/latest/APIReference/API_route53resolver_FirewallRule.html)).
- **Failure mode.** Leave `FirewallFailOpen` disabled, the default: a query DNS Firewall cannot evaluate is refused.
- **Protection against removal.** Turn on mutation protection for the association, so nobody removes it by accident.
- **Pilot.** Run the catch-all as ALERT, with Resolver query logging to CloudWatch Logs. A Zscaler domain missing from the list would cut every user off, so keep ALERT through the pilot and at least one weekly connector update. Add what is legitimately missing, checked against the domains Zscaler publishes, then switch the catch-all to BLOCK.

**What the name filter stops, and what it does not.**

- **It stops lookups.** Every name not on the list fails to resolve: telemetry or update checks a future release might add, and data smuggled out in lookups of a foreign domain.
- **It does not stop connections to a bare address.** A program that connects to a hard-coded IP address on port 443 never asks the resolver. The full design's firewall refuses such connections; this filter never sees them.
- **It does not narrow AWS.** The list must name all of `amazonaws.com`, because AWS traffic now leaves through the NAT gateways. That includes other accounts' S3 buckets and services in other regions. An S3 gateway endpoint policy that allows only the attachments bucket and ECR's layer bucket closes this for S3 in us-east-1.

**Failures that change.**

| Failure | Effect | Recovery |
| --- | --- | --- |
| The backend task or the frontend task | The API or the web UI stops; live connections drop | Automatic: ECS starts a replacement, which serves once the ALB sees it healthy |
| The zone without the database | Its task stops; ZPA uses the other App Connector | Automatic: ECS starts a replacement in the other zone |
| The database's zone | Multica is down | Wait for the zone, or restore the database into the other zone, update `DATABASE_URL` and redeploy the backend; plan for an hour or more |

**Monthly baseline** (us-east-1, on-demand, 730 hours). Rates that also appear under Sizing and cost come from there. The new lines come from the AWS Price List, published 10 and 11 December 2026 and read on 13 December 2026.

| Item | Rate | Per month |
| --- | --- | --- |
| ECS orchestration | no charge | $0.00 |
| Fargate, backend: 1 task of 1 vCPU and 2 GB, ARM | $0.03238 per vCPU-hour + $0.00356 per GB-hour | $28.84 |
| Fargate, frontend: 1 task of 0.5 vCPU and 1 GB, ARM | the same rates | $14.42 |
| RDS db.t4g.medium, Single-AZ instance | $0.065 an hour | $47.45 |
| RDS storage: 20 GiB gp3, Single-AZ | $0.115 per GB-month | $2.30 |
| ALB, assuming 1 LCU | $0.0225 an hour + $0.008 per LCU-hour | $22.27 |
| WAF: web ACL and 2 rules, until 31 January 2027 | $5 + 2 × $1; $0.60 per million requests | $7.00 + requests |
| NAT gateways: 2, with their public IPv4 addresses | $0.045 + $0.005 an hour each; $0.045 per GB | $73.00 + data |
| App Connectors: 2 × m5a.xlarge | $0.172 an hour each (Linux rate; $0.230 if billed as RHEL) | $251.12 |
| App Connector disks: 2 × 80 GB gp3 | $0.08 per GB-month | $12.80 |
| KMS: 4 keys | $1 per key, rising to $3 after the second yearly rotation | $4.00 |
| Secrets Manager: 3 secrets | $0.40 per secret | $1.20 |
| Route 53 private hosted zone | $0.50 per zone | $0.50 |
| Route 53 Resolver DNS Firewall | $0.0005 per listed domain; $0.60 per million queries | under $0.01 + queries |
| **Total** |  | **$465** |

The usage-based charges listed under Sizing and cost still apply, except those of the endpoints and the firewall. In their place, the NAT gateways charge $0.045 per GB for AWS traffic other than S3, and the query logs add to CloudWatch Logs. Without App Connectors of its own, the lean variant would cost about $164 a month: one NAT gateway for the tasks instead of the connectors and their two.

**Adding back.** Each row can be added on its own:

| Addition | What it buys | Per month |
| --- | --- | --- |
| Multi-AZ database (db.t4g.medium, 20 GiB) | failover in typically 60 to 120 seconds instead of a manual restore; shorter maintenance | +$49.02 |
| A second backend task and ElastiCache Serverless for Valkey | the API stays up when one task fails | +$34.97 |
| A second frontend task | the web UI stays up when one task fails | +$14.42 |
| db.m8g.large instead of db.t4g.medium | steady CPU without burst charges | +$75.19 |
| The full design's network: interface endpoints in both zones and the Slack firewall, which waives one NAT gateway's hourly charge | AWS traffic off the internet; outbound connections filtered, not just lookups | +$357.70 |

With the first row, at about $514, losing either zone costs minutes rather than a restore. That is where the lean variant should go once Multica is something people cannot work without.

**Rollout.** The steps under Rollout plan and open decisions apply with these differences:

- **Foundations:** build the two connector zones only. Create no interface endpoints, no Network Firewall and no firewall tier, and route each app subnet to its zone's NAT gateway. Add the DNS Firewall rule group with the catch-all on ALERT, and Resolver query logging.
- **Data services:** RDS on db.t4g.medium in one zone; no ElastiCache.
- **Multica:** both services with one task, no Redis settings, and the security groups above.
- **Pilot:** review the query logs, the App Connectors' included, through at least one weekly connector update, then switch the catch-all to BLOCK. Confirm that a lookup of an unlisted name from the backend task (through ECS Exec) returns NXDOMAIN, and that a Slack DM still gets an answer.

## Rollout plan and open decisions

**Order of work.** Each step only starts once the previous one is in place:

1. **Decide and start the long lead items.**
   - Settle the open decisions below.
   - Make sure fork release v0.15.0-paswolf.3 or later is published.
   - Create the SES domain identity and request production access at once; AWS takes up to 96 hours to answer.
   - Agree the hostname, the application segment and the access policy with the Zscaler administrators, and get a provisioning key for a new App Connector group.
2. **Foundations (Terraform).** Build the following:
   - the VPC, subnets, NAT gateways, VPC endpoints and Flow Logs;
   - the Network Firewall with its Slack rule group and logs, and the routes through it to one connector zone's NAT gateway;
   - the KMS keys;
   - the private hosted zone, the ACM certificate and its validation record;
   - the internal ALB with its target groups and listeners, and the WAF web ACL with its rules in Count mode;
   - the SES configuration set and SMTP user;
   - the ECR repositories.
3. **ZPA path.** Launch the App Connectors in their subnets and confirm they show as connected in ZPA. Create the application segment for `multica.example.com` on ports 443 and 80, and an access policy for the pilot group only.
4. **Data services.** Create these:
   - RDS, with the `multica` role and database;
   - ElastiCache Serverless for Valkey;
   - the S3 bucket;
   - the Secrets Manager secrets.
5. **Multica.**
   - Copy the images to ECR.
   - Create the cluster, the IAM roles, the task definitions and the two services, with the pipeline's privacy check in place.
   - Run the smoke test from a laptop through ZPA.
6. **Hardening before users.**
   - Turn on agent-secret encryption: create the key service's database role, add the first data key with the backend-role check, run `encrypt`, then `status`.
   - Set up the alarms and run a first restore drill.
7. **Pilot.** Limit access to one team, both in the ZPA access policy and with `ACCESS_ALLOWED_EMAILS`. Then review the WAF logs and switch the rules to Block, check sizing and the login rate limits, and widen both lists to the company.
8. **Slack.** If the company's Slack workspace requires admin approval for apps, get it for the pilot agents' apps. Create one Slack app per agent from the manifest in Multica's Slack guide, and connect it under the agent's **Messaging** section.

**To confirm in the pilot.** These are assumptions the pilot must check:

- The pipeline's scale-to-zero step leaves no old backend task running when the new ones start.
- The 300-second health check grace period covers the first deployment's migrations.
- ECS Exec works with all capabilities dropped from the backend container.
- The backend can run as a non-root user (the follow-up under Security and privacy).
- No WAF false positives with the size rule overridden.
- Login rate limits of 60 and 120 a minute per App Connector are enough on the busiest morning.
- Browser and daemon WebSockets stay connected through ZPA over a whole working day.
- A Slack app connects and answers a DM through the firewall, and a request from a backend task to any other site is refused and appears in the firewall's logs.

**Open decisions.**

| Decision | Options | Recommendation |
| --- | --- | --- |
| Full design or lean variant | the full design, about $1,142 a month; or the lean variant, about $465 | the lean variant; add the Multi-AZ database, about $514, once teams depend on Multica |
| App Connectors | a dedicated pair in this VPC; or existing connectors in an AWS network this VPC joins | a dedicated pair, unless such a network already exists and the network team runs it |
| Agent daemons on servers | laptops only; or Zscaler Cloud Connector or Branch Connector for build machines and cloud development hosts | laptops only for the pilot; decide on Cloud Connector once teams ask for agents on servers |
| Region-level recovery | restore within us-east-1 only; or a second region with a multi-Region KMS key, copied backups and a replicated bucket | decide before creating `multica-data-keys`, because a key cannot become multi-Region later |
| AI providers and repositories | which providers, accounts and repositories agents may use | a policy decision, owned outside this design |
| Mail sending | SES SMTP with a scoped IAM user; or SES Mail Manager's SMTP ingress | SES SMTP, unless policy forbids long-lived IAM keys |
| Database | Multi-AZ DB instance; Multi-AZ DB cluster; Aurora | Multi-AZ DB instance |
| Egress for Slack | Network Firewall in this VPC with a Slack-only allowlist; or central filtered egress the company already runs | the firewall in one connector zone, unless central egress exists |
| Chat integration | Slack; other platforms, each with its own domains on the allowlist | Slack, one Slack app per agent |

## References

All AWS and Zscaler pages were read on 12 December 2026.

**Companion design**

- [Multica on Amazon EKS: production deployment design](PRODUCTION_EKS.md)

**Multica (paswolf fork, tag v0.15.0-paswolf.3)**

- [Advanced self-hosting guide](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/SELF_HOSTING_ADVANCED.md)
- [Agent secret encryption](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/docs/agent-secret-encryption.md)
- [Environment reference (.env.example)](https://github.com/paswolf/multica/blob/v0.15.0-paswolf.3/.env.example)
- [Helm chart](https://github.com/paswolf/multica/tree/v0.15.0-paswolf.3/deploy/helm/multica), the source of the settings and sizes carried into the task definitions

**Zscaler Private Access**

- [ZPA cloud architecture](https://help.zscaler.com/zpa/understanding-zpa-cloud-architecture) and [AWS reference architecture (PDF)](https://help.zscaler.com/downloads/zpa/reference-architecture/zero-trust-access-private-apps-aws-zscaler-private-access/Zero-Trust-Access-to-Private-Apps-in-AWS-with-Zscaler-Private-Access.pdf)
- [App Connector deployment guide for AWS](https://help.zscaler.com/zpa/connector-deployment-guide-amazon-web-services), [about deploying connectors](https://help.zscaler.com/zpa/about-deploying-connectors) and [connector groups](https://help.zscaler.com/zpa/about-connector-groups)
- [IP ranges and ports](https://config.zscaler.com/private.zscaler.com/zpa) and [software updates](https://help.zscaler.com/zpa/understanding-software-updates-private-access)
- [Application segments](https://help.zscaler.com/zpa/configuring-application-segments), [double encryption](https://help.zscaler.com/zpa/about-double-encryption) and [timeout policies](https://help.zscaler.com/zpa/configuring-timeout-policies)
- [Client Connector](https://help.zscaler.com/zscaler-client-connector/what-is-zscaler-client-connector), [synthetic IP range](https://help.zscaler.com/zscaler-client-connector/configuring-zscaler-client-connector-synthetic-ip-range) and [Linux install options](https://help.zscaler.com/zscaler-client-connector/customizing-zscaler-client-connector-install-options-linux)
- [Browser Access](https://help.zscaler.com/zpa/about-BrowserAccess) and [Cloud Connector](https://help.zscaler.com/cloud-branch-connector/what-zscaler-cloud-connector)

**Amazon ECS and Fargate**

- [ECS pricing](https://aws.amazon.com/ecs/pricing/) and [Fargate pricing](https://aws.amazon.com/fargate/pricing/)
- [Fargate task sizes](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html), [ARM64 on ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm64.html) and [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)
- [ECS interface endpoints](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/vpc-endpoints.html) and [ECR interface endpoints](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html)
- [Rolling deployments](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-ecs.html), [circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html) and [blue/green deployments](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-blue-green.html)
- [Task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html), [task roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html) and [secrets from Secrets Manager](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)
- [ECS Exec](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-exec.html)
- [ECS with an ALB](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html) and [Service Connect](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/interconnecting-services.html)
- [Container Insights](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/cloudwatch-container-insights.html)

**Networking and edge**

- [PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/) and [VPC pricing](https://aws.amazon.com/vpc/pricing/)
- [Route 53 private hosted zones](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zones-private.html)
- [ALB security policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html), [ALB attributes](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html), [target groups](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-target-groups.html) and [X-Forwarded headers](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html)
- [AWS WAF FAQ](https://aws.amazon.com/waf/faqs/), [baseline managed rule groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html) and [WAF pricing](https://aws.amazon.com/waf/pricing/)

**Data**

- [RDS for PostgreSQL release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html) and [trusted extensions](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.FeatureSupport.Extensions.html)
- [RDS SSL/TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) and [RDS Proxy pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html)
- [Multi-AZ instance failover](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html) and [Multi-AZ DB cluster limitations](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts.Limitations.html)
- [RDS-managed master passwords](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html) and [CloudWatch Database Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Database-Insights.html)
- [ElastiCache in-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html), [RBAC](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html) and [cache setup and ports](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/set-up.html)

**Keys and secrets**

- [KMS key rotation](https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html), [deleting keys](https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html) and [KMS pricing](https://aws.amazon.com/kms/pricing/)

**Amazon SES**

- [SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html) and [VPC endpoints](https://docs.aws.amazon.com/ses/latest/dg/send-email-set-up-vpc-endpoints.html)
- [Custom MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html) and [DMARC](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)
- [Production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), [suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html) and [SES pricing](https://aws.amazon.com/ses/pricing/)

**Prices**

- AWS Price List Bulk API for us-east-1 (`pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<service>/current/us-east-1/index.json`), published 3 to 11 December 2026.
- AWS's on-demand EC2 and EBS price data for US East (N. Virginia), read on 12 December 2026.
