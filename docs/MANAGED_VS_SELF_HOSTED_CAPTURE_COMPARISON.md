# Managed vs Self-Hosted Capture Comparison

**Last Updated:** 2026-12-01

| Dimension | `ExistingSelfHostedBotProvider` (Current Primary) | `RecallMeetingProvider` (Optional Managed Adapter) |
| :--- | :--- | :--- |
| **External Vendor Dependency** | **None** (`0` third-party bot API keys needed) | Requires `RECALL_API_KEY` + `RECALL_WEBHOOK_SECRET` |
| **Infrastructure** | Docker/ECS `bot-engine` (`worker-1`, `worker-2`, CDP, PulseAudio, FFmpeg) | Managed cloud bots hosted by Recall.ai |
| **Latency / Scale Ceiling** | Bounded by container pool size (1 active meeting per browser worker; horizontally auto-scaled via ECS/K8s) | Scales per Recall plan (`join_at > 10m` bypasses ad-hoc pool limits) |
| **Google Meet IP & Auth Resilience** | Datacenter IPs can trigger `"You can't join this video call"` on strict calls unless using real signed-in Workspace bots | Supports SAML Legacy SSO + Google Login Groups (`~30` buffer/login) and managed egress |
| **AI & Storage Pipeline** | **Identical:** Both feed `audioQualityService` -> `WhisperTranscriptionService` -> `DeepSeekSummarizerService` -> Postgres | Same local `finalizeMeeting()` pipeline via `fetchArtifacts()` |
| **Direct Cost** | Compute only (EC2/ECS Fargate + storage + Groq/DeepSeek) | `~$0.50/hr` per active bot + compute/storage for control plane |
