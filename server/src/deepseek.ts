import OpenAI from 'openai';
import {
  MeetingIntelligenceSchema,
  MeetingParticipant,
  StructuredMeetingDetails,
  TranscriptSegment,
} from './types.js';

export interface SummarizeContext {
  meetingId?: string;
  platform?: string;
  participants?: MeetingParticipant[];
  segments?: TranscriptSegment[];
  allowMockFallback?: boolean;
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

    const systemPrompt = `
You are an expert executive meeting intelligence assistant.
Analyze the transcript and extract ONLY facts directly supported by the transcript.
CRITICAL GROUNDING & ANTI-HALLUCINATION RULES:
1. Never invent participant names, company names, financial commitments, or deadlines.
2. If an action item does not have an explicit owner named in the transcript, set "owner" to "Unassigned".
3. Every key decision and commitment must provide evidenceTimestamp in seconds matching the discussion.
4. If the transcript discusses placement drives (CTC, eligibility, service bond), extract those accurately.
5. SHORT OR BRIEF CALLS: If the call was short (e.g., 1-2 minutes or only a few exchanges), the executiveSummary MUST explicitly state: "The call was brief. The participants discussed only [exact discussion topic] and agreed on [outcome]. No other agenda items were covered."
6. LONG OR IN-DEPTH CALLS: If the call was an extended discussion, provide full structured Minutes of Meeting (MoM) capturing all topics, numbers, models, and action items faithfully.
7. NEVER invent discussions, topics, decisions, or action items that were not stated in the transcript.
Output valid JSON matching this schema:
{
  "companyName": "string",
  "meetingType": "CAMPUS_PLACEMENT_DRIVE" | "CLIENT_DISCOVERY" | "SPRINT_MILESTONE" | "INTERNAL_SYNC",
  "executiveSummary": "string",
  "participants": [{ "participantName": "string", "speakerId": "string" }],
  "discussionTopics": [{ "topic": "string", "details": ["string"] }],
  "speakerDiscussions": [{ "speakerId": "string", "speakerName": "string", "discussion": "string", "startTimestamp": 0, "endTimestamp": 0 }],
  "rolesOffered": [{ "roleTitle": "string", "stipendOrCTC": "string", "location": "string", "serviceBond": "string" }],
  "eligibilityCriteria": { "targetBranches": ["string"], "minimumCGPA": "string", "backlogPolicy": "string", "graduationYear": "string" },
  "keyDecisions": [{ "decision": "string", "evidenceTimestamp": 0 }],
  "actionItems": [{ "role": "string", "task": "string", "owner": "string", "deadline": "string", "status": "OPEN" }],
  "commitments": [{ "description": "string", "value": "string", "source": "string", "evidenceTimestamp": 0, "confidence": 0.9 }],
  "risksAndChallenges": ["string"],
  "importantQuestions": ["string"],
  "unresolvedIssues": ["string"],
  "slideReferences": []
}`;

    try {
      const completion = await this.client.chat.completions.create({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: `Meeting Title: ${meetingTitle}\nPlatform: ${context?.platform || 'UNKNOWN'}\nKnown Roster: ${
              context?.participants?.map((p) => p.displayName).join(', ') || 'None'
            }\n\nTranscript:\n${consolidatedTranscript}`,
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      });

      const responseContent = completion.choices[0]?.message?.content || '{}';
      const parsedJson = JSON.parse(responseContent);
      return MeetingIntelligenceSchema.parse(parsedJson);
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
    const chunkSize = 18000;
    const summaries: string[] = [];
    for (let i = 0; i < transcript.length; i += chunkSize) {
      const slice = transcript.slice(i, i + chunkSize);
      const res = await this.client.chat.completions.create({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'system',
            content: 'Summarize this meeting segment faithfully, preserving all decisions, commitments, numbers, owners, deadlines, and timestamps.',
          },
          { role: 'user', content: `Meeting: ${meetingTitle}\nSegment:\n${slice}` },
        ],
        temperature: 0.1,
      });
      const content = res.choices[0]?.message?.content;
      if (content) summaries.push(content);
    }
    return summaries.join('\n\n---\n\n');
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
