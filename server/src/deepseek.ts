import OpenAI from 'openai';
import {
  MeetingIntelligenceSchema,
  MeetingParticipant,
  StructuredMeetingDetails,
  SummaryTemplateType,
  TranscriptSegment,
} from './types.js';

export interface SummarizeContext {
  meetingId?: string;
  platform?: string;
  participants?: MeetingParticipant[];
  segments?: TranscriptSegment[];
  durationSeconds?: number;
  captionReference?: string;
  template?: SummaryTemplateType;
  allowMockFallback?: boolean;
}

const TEMPLATE_INSTRUCTIONS: Record<SummaryTemplateType, string> = {
  GENERAL:
    'Template Focus (General): Provide a balanced executive overview, clear chronological topics, explicit decisions, and concrete action items.',
  PROJECT_REVIEW:
    'Template Focus (Project Review): Emphasize milestone progress, blockers/risks, scope or timeline changes, owners, and technical/delivery decisions.',
  CLIENT_MEETING:
    'Template Focus (Client Meeting): Highlight client requirements, expectations, commitments made, pricing/timeline discussions, open questions, and next-step owners.',
  PLANNING:
    'Template Focus (Planning): Focus on goals, prioritization trade-offs, dependencies, resource assignments, target dates, and agreed deliverables.',
  INTERVIEW:
    'Template Focus (Interview): Summarize candidate/subject background covered, key questions asked, concrete answers/signals observed, and follow-up evaluation steps without inventing scores.',
  WEEKLY_STATUS:
    'Template Focus (Weekly Status): Group updates by workstream/speaker (completed work, current blockers, upcoming priorities), highlighting decisions and cross-team action items.',
};

export function getTemplateInstruction(template?: SummaryTemplateType): string {
  return TEMPLATE_INSTRUCTIONS[template || 'GENERAL'] || TEMPLATE_INSTRUCTIONS.GENERAL;
}

export class DeepSeekSummarizerService {
  private client: OpenAI | null = null;
  private apiKey: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.DEEPSEEK_API_KEY || '';
    if (this.apiKey && this.apiKey !== 'your_deepseek_api_key_here') {
      this.client = new OpenAI({
        baseURL: 'https://api.deepseek.com',
        apiKey: this.apiKey,
      });
    }
  }

  public setApiKey(key: string) {
    this.apiKey = key;
    this.client = new OpenAI({
      baseURL: 'https://api.deepseek.com',
      apiKey: this.apiKey,
    });
  }

  private isMockAllowed(context?: SummarizeContext): boolean {
    if (typeof context?.allowMockFallback === 'boolean') return context.allowMockFallback;
    return process.env.NODE_ENV === 'test' || process.env.ALLOW_MOCK_AI === 'true';
  }

  public async summarizeMeeting(
    meetingTitle: string,
    transcript: string,
    context?: SummarizeContext
  ): Promise<StructuredMeetingDetails> {
    if (!transcript || transcript.trim().length === 0) {
      throw new Error('Transcript is empty. Cannot generate summary.');
    }

    if (!this.client) {
      if (this.isMockAllowed(context)) {
        return this.generateMockSummary(meetingTitle, transcript);
      }
      throw new Error('DEEPSEEK_API_KEY is missing or invalid. Refusing to generate mock summary in production.');
    }

    // Two-stage hierarchical summarization for long transcripts (> 24k chars)
    let consolidatedTranscript = transcript;
    if (transcript.length > 24000) {
      consolidatedTranscript = await this.condenseLongTranscript(meetingTitle, transcript);
    }

    const durationMinutes = context?.durationSeconds ? Math.round(context.durationSeconds / 60) : undefined;
    const isGenuinelyBrief =
      (typeof durationMinutes === 'number' ? durationMinutes < 5 : transcript.length < 3000) &&
      (context?.segments ? context.segments.length < 20 : transcript.length < 3000);

    const depthInstruction = isGenuinelyBrief
      ? `5. SHORT OR BRIEF CALLS: Because this call was brief (~${durationMinutes ?? '<5'} min), the executiveSummary MUST state: "The call was brief. The participants discussed only [exact topic] and agreed on [outcome]. No other agenda items were covered."`
      : `5. PROPORTIONAL FULL-CALL DEPTH (${durationMinutes ? `~${durationMinutes} minutes` : `${transcript.length} chars`}): This is NOT a brief call—NEVER describe it as brief. Write a comprehensive, multi-paragraph executiveSummary covering the entire chronological arc from start to finish. Populate discussionTopics thoroughly (one entry per distinct topic/activity/phase, each with concrete multi-bullet details), capture every major participant's contributions in speakerDiscussions, and extract all keyDecisions, actionItems, commitments, risksAndChallenges, and importantQuestions with accurate timestamps.`;

    const templateInstruction = getTemplateInstruction(context?.template);

    const systemPrompt = `
You are an expert executive meeting intelligence assistant.
Analyze the transcript and extract ONLY facts directly supported by the transcript.
${templateInstruction}
CRITICAL GROUNDING & ANTI-HALLUCINATION RULES:
1. Never invent participant names, company names, financial commitments, owners, or deadlines.
2. If an action item does not have an explicit owner named in the transcript, set "owner" to "Unassigned". Omit "deadline" if no deadline was stated.
3. Every discussionTopic must include "timestampSec" (seconds), every keyDecision must include "context" and "evidenceTimestamp" (seconds), and every actionItem must include "priority" ("LOW" | "MEDIUM" | "HIGH") and "evidenceTimestamp" (seconds) matching the transcript [MM:SS] timestamps.
4. Preserve the exact canonical "speakerId" and "speakerName" labels provided in the transcript (e.g., [01:25] [speaker_01 | Name]) in speakerDiscussions and participants; NEVER invent phantom "Unknown" speakers when a speaker label is already present.
5. If the transcript discusses placement drives (CTC, eligibility, service bond), extract those accurately.
${depthInstruction.replace(/^5\./, '6.')}
7. NEVER invent discussions, topics, decisions, or action items that were not stated in the transcript.
Output valid JSON matching this schema:
{
  "companyName": "string",
  "meetingType": "CAMPUS_PLACEMENT_DRIVE" | "CLIENT_DISCOVERY" | "SPRINT_MILESTONE" | "INTERNAL_SYNC",
  "executiveSummary": "string",
  "participants": [{ "participantName": "string", "speakerId": "string" }],
  "discussionTopics": [{ "topic": "string", "details": ["string"], "context": "string", "timestampSec": 0 }],
  "speakerDiscussions": [{ "speakerId": "string", "speakerName": "string", "discussion": "string", "startTimestamp": 0, "endTimestamp": 0 }],
  "rolesOffered": [{ "roleTitle": "string", "stipendOrCTC": "string", "location": "string", "serviceBond": "string" }],
  "eligibilityCriteria": { "targetBranches": ["string"], "minimumCGPA": "string", "backlogPolicy": "string", "graduationYear": "string" },
  "keyDecisions": [{ "decision": "string", "context": "string", "evidenceTimestamp": 0 }],
  "actionItems": [{ "role": "string", "task": "string", "owner": "string", "deadline": "string", "priority": "MEDIUM", "status": "OPEN", "evidenceTimestamp": 0 }],
  "commitments": [{ "description": "string", "value": "string", "source": "string", "evidenceTimestamp": 0, "confidence": 0.9 }],
  "risksAndChallenges": ["string"],
  "importantQuestions": ["string"],
  "unresolvedIssues": ["string"],
  "slideReferences": []
}`;

    const captionHint = context?.captionReference
      ? `\n\nParticipant Speaker Reference (from live captions):\n${context.captionReference.slice(0, 6000)}`
      : '';

    const requestCompletion = async (extraInstruction = '') => {
      const completion = await this.client!.chat.completions.create({
        model: 'deepseek-chat',
        max_tokens: 8192,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: `Meeting Title: ${meetingTitle}\nPlatform: ${context?.platform || 'UNKNOWN'}\nDuration: ${
              durationMinutes ? `${durationMinutes} minutes` : 'Unknown'
            }\nKnown Roster: ${
              context?.participants?.map((p) => p.displayName).join(', ') || 'None'
            }${captionHint}${extraInstruction}\n\nTranscript:\n${consolidatedTranscript}`,
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      });

      const choice = completion.choices[0];
      const responseContent = choice?.message?.content || '{}';
      if (choice?.finish_reason === 'length') {
        throw new SyntaxError('DeepSeek JSON response reached max_tokens output limit');
      }
      return MeetingIntelligenceSchema.parse(JSON.parse(responseContent));
    };

    try {
      try {
        return await requestCompletion();
      } catch (firstErr: any) {
        if (firstErr instanceof SyntaxError) {
          return await requestCompletion(
            '\n\nCRITICAL FORMATTING NOTE: Keep individual field strings concise and avoid repetitive phrasing so the complete valid JSON object finishes cleanly without truncation while still covering every major topic across the full meeting.'
          );
        }
        throw firstErr;
      }
    } catch (err: any) {
      if (this.isMockAllowed(context)) {
        console.warn('DeepSeek API error in test/mock mode; using fallback:', err.message);
        return this.generateMockSummary(meetingTitle, transcript);
      }
      throw new Error(`DeepSeek summarization failed: ${err.message}`);
    }
  }

  private async condenseLongTranscript(meetingTitle: string, transcript: string): Promise<string> {
    if (!this.client) return transcript;
    const chunkSize = 24000;
    const slices: string[] = [];
    for (let i = 0; i < transcript.length; i += chunkSize) {
      slices.push(transcript.slice(i, i + chunkSize));
    }

    const totalChunks = slices.length;
    const summaries: string[] = new Array(totalChunks);
    const batchSize = 4;

    for (let start = 0; start < totalChunks; start += batchSize) {
      const batch = slices.slice(start, start + batchSize);
      await Promise.all(
        batch.map(async (slice, offset) => {
          const chunkIndex = start + offset + 1;
          const res = await this.client!.chat.completions.create({
            model: 'deepseek-chat',
            max_tokens: 2000,
            messages: [
              {
                role: 'system',
                content:
                  'Extract detailed chronological meeting notes for this segment. Preserve EVERY topic discussed, participant viewpoints, project/technical/team updates, decisions, commitments, numbers, owners, deadlines, and timestamps without skipping sections.',
              },
              { role: 'user', content: `Meeting: ${meetingTitle}\nSegment ${chunkIndex} of ${totalChunks}:\n${slice}` },
            ],
            temperature: 0.1,
          });
          const content = res.choices[0]?.message?.content;
          if (content) summaries[start + offset] = `### Segment ${chunkIndex}/${totalChunks}\n${content}`;
        })
      );
    }

    const merged = summaries.filter(Boolean).join('\n\n---\n\n');
    // Keep final synthesis prompt within DeepSeek context limits for 3-5h+ caption-heavy meetings
    if (merged.length > 90000) {
      return this.condenseLongTranscript(meetingTitle, merged);
    }
    return merged;
  }

  public generateMockSummary(meetingTitle: string, transcript: string): StructuredMeetingDetails {
    const isPlacement =
      transcript.toLowerCase().includes('ctc') ||
      transcript.toLowerCase().includes('placement') ||
      transcript.toLowerCase().includes('stipend');

    return MeetingIntelligenceSchema.parse({
      companyName: isPlacement ? 'TCS / Partner Tech Corp' : 'Internal Core Team',
      meetingType: isPlacement ? 'CAMPUS_PLACEMENT_DRIVE' : 'INTERNAL_SYNC',
      executiveSummary: `Discussion during "${meetingTitle}". Key stakeholders reviewed operational milestones and action items.`,
      rolesOffered: isPlacement
        ? [
            {
              roleTitle: 'Software Engineer (Trainee)',
              stipendOrCTC: '7.5 LPA',
              location: 'Bengaluru / Hyderabad',
              serviceBond: '1 Year',
            },
          ]
        : undefined,
      eligibilityCriteria: isPlacement
        ? {
            targetBranches: ['CSE', 'IT', 'ECE'],
            minimumCGPA: '7.0',
            backlogPolicy: 'No active backlogs',
            graduationYear: '2026',
          }
        : undefined,
      keyDecisions: [{ decision: 'Confirmed technical evaluation and rollout schedule.' }],
      actionItems: [
        {
          role: 'PLACEMENT_CELL',
          task: 'Distribute corporate recruiter alignment calendar',
          owner: 'Placement Officer',
          deadline: 'Next Monday',
          status: 'OPEN',
        },
      ],
      risksAndChallenges: ['Concurrent meetings overlap during peak campus drive hours.'],
    });
  }
}
