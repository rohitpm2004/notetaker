# Meeting Capture Cost Model

**Last Updated:** 2026-12-01

---

## 1. Cost Components per 1 Hour of Recorded Meeting (Self-Hosted Primary vs Managed Comparison)

| Component | Self-Hosted Primary (`bot-engine`) | Optional Managed (`RecallMeetingProvider`) |
| :--- | :--- | :--- |
| **Bot Join & Media Capture Worker** | `~$0.05 - $0.09 / hr` (AWS Fargate 2 vCPU / 4 GB task active during call; scales to 0 idle) | `~$0.50 / hr` (Recall PAYG prorated to the second, Calendar API free) |
| **Optional Bot Google Workspace Seat** | `~$6 - $7 / mo` per shared platform account (handles sequential/concurrent pool, NOT per employee) | `~$6 - $7 / mo` per shared Google Login (`~30` concurrent buffer) |
| **Whisper Audio Transcription (Groq)** | `~$0.04 - $0.11 / hr` depending on Groq Whisper model | Identical (using Sampark Saathi's `WhisperTranscriptionService`) |
| **DeepSeek Summary Extraction** | `< $0.01 / meeting` | Identical |
| **Video/Audio Storage (S3 + Postgres)** | `~$0.023 / GB-month` (~`250 MB/hr` WebM+MP3) | Identical (downloaded via `fetchArtifacts()` into Sampark storage) |

---

## 2. Scaling Takeaway

- **Bot seats scale with concurrent peak meetings, NOT user count:** 1,000 employees hosting 15 concurrent peak calls require only 15 active worker containers (not 1,000 Workspace accounts).
- Self-hosted capture saves ~80–85% on raw per-hour media bot cost compared to managed bot SaaS, provided authenticated platform bot accounts are configured for strict Workspace meetings.
