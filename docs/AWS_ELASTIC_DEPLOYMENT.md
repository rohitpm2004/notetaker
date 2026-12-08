# AWS Elastic Bot Worker Deployment Guide

Sampark Saathi supports three `WORKER_ORCHESTRATOR_MODE` settings so you can start locally on a single host and scale out horizontally on AWS with zero code changes:

- **`pool`** *(default dev)*: Fixed warm workers from `MEETING_BOT_URLS` plus any self-registered workers (`POST /api/workers/register`).
- **`docker`** *(single-EC2 / local server)*: Spawns paired `chrome-cdp` + `meeting-bot` containers dynamically when demand or `WORKER_PREWARM_LEAD_SECONDS` (`90s`) ahead of calls needs slots, guarded by host free RAM (`ELASTIC_MIN_FREE_RAM_MB=1800`), and removes idle dynamic containers after `WORKER_IDLE_TIMEOUT`.
- **`ecs`** *(multi-node AWS production)*: Calls AWS ECS Fargate `RunTask` on demand using [aws-ecs-worker-task.json](../deploy/aws-ecs-worker-task.json), boots isolated `2 vCPU / 4 GB` (`1 GB` `/dev/shm`) worker tasks, self-registers via private VPC IP, uploads recordings to S3, and stops idle tasks automatically (`StopTask`) down to `MIN_WARM_WORKERS`.

---

## 1. Build & Push Worker Images to Amazon ECR

```bash
aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com

docker build -t sampark-chrome-cdp:latest -f bot-engine/Dockerfile.chrome-cdp bot-engine
docker build -t sampark-meeting-bot:latest -f bot-engine/Dockerfile.production bot-engine

docker tag sampark-chrome-cdp:latest <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/sampark-chrome-cdp:latest
docker tag sampark-meeting-bot:latest <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/sampark-meeting-bot:latest

docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/sampark-chrome-cdp:latest
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/sampark-meeting-bot:latest
```

---

## 2. Register ECS Fargate Cluster & Task Definition

1. Create an ECS cluster (`sampark-saathi-workers`).
2. Replace `<AWS_ACCOUNT_ID>` and `<AWS_REGION>` in [aws-ecs-worker-task.json](../deploy/aws-ecs-worker-task.json) and register:
   ```bash
   aws ecs register-task-definition --cli-input-json file://deploy/aws-ecs-worker-task.json
   ```
3. Ensure the security group attached to `ECS_SECURITY_GROUPS` allows inbound TCP `3000` from the control-plane security group, and outbound HTTPS/TCP to the control plane (`CONTROL_PLANE_PUBLIC_URL`), S3, and Google Meet.

---

## 3. Configure Control Plane Environment (`server/.env`)

```env
WORKER_ORCHESTRATOR_MODE=ecs
MIN_WARM_WORKERS=0
MAX_WORKER_CONTAINERS=0              # 0 = elastic/unbounded up to AWS Fargate vCPU quota
MAX_GLOBAL_ACTIVE_MEETINGS=0         # 0 = elastic/unbounded across all tenants
WORKER_PREWARM_LEAD_SECONDS=90       # Warm containers 90s before scheduled call start
WORKER_STARTUP_TIMEOUT=60000
WORKER_IDLE_TIMEOUT=120000           # Reclaim idle dynamic workers 2m after final upload

AWS_REGION=ap-south-1
ECS_CLUSTER=sampark-saathi-workers
ECS_TASK_DEFINITION=sampark-meeting-worker
ECS_SUBNETS=subnet-xxxx,subnet-yyyy
ECS_SECURITY_GROUPS=sg-xxxx
ECS_ASSIGN_PUBLIC_IP=ENABLED         # Use DISABLED if running private subnets with NAT Gateway

BOT_SERVICE_KEY=<strong-random-shared-secret>
BOT_SESSION_ENCRYPTION_KEY=<64-char-hex-secret>
CONTROL_PLANE_PUBLIC_URL=https://api.your-domain.com
```

For single-EC2 Docker scaling instead of Fargate:

```env
WORKER_ORCHESTRATOR_MODE=docker
MIN_WARM_WORKERS=1
MAX_WORKER_CONTAINERS=0
ELASTIC_MIN_FREE_RAM_MB=1800
WORKER_DOCKER_IMAGE=sampark-meeting-bot:latest
CHROME_CDP_DOCKER_IMAGE=sampark-chrome-cdp:latest
WORKER_DOCKER_NETWORK=bridge
```
